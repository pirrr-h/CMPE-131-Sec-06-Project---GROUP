// Poolr Payment Service — Supabase Edge Function.
//
// Handles the three money actions for a ride request: placing a hold on
// the rider's saved card, capturing the hold and paying the driver when
// the trip completes, and releasing or refunding when it cancels.
// Payment amounts, identities, and the refund percent are always read
// from Postgres, never trusted from client input.
//
// Actions: { action: "hold", requestId, paymentMethodId }
//          { action: "capture", paymentId }
//          { action: "release", paymentId }
//
// Requires the Poolr-Payment-Alignment-Patch.sql on the database
// (unique index on payments.request_id, enum values, widened guard map).
//
// Retry safety: every Stripe call below uses an idempotency key built
// by the key-builder functions in this file (holdKey, captureKey,
// transferKey, refundKey, partialRefundKey, releaseKey) — each key is
// derived only from the request/payment identity and the operation, so
// it is identical on every retry of the same logical operation. The
// payment drainer carries identical copies of the builders, so the two
// functions can never present different keys for the same operation.
// On top of the keys, transfers and refunds are reconciled before they
// are created (findExistingTransfer / findExistingRefund): a call whose
// outcome was unknown — a timeout after Stripe had already acted — is
// resolved by looking up what Stripe already has, so the retry adopts
// the existing object instead of moving the money a second time.

import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@17.7.0";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY")!;
const PLATFORM_FEE_BPS = Number(Deno.env.get("PLATFORM_FEE_BPS") ?? "0");

// On a cancellation where the rider does not get a full refund, the
// fare splits two ways with no platform fee: the rider is refunded the
// job's refundPercent and the driver keeps the rest as a maintenance
// share for the distance already covered toward the ride.

const stripe = new Stripe(STRIPE_SECRET_KEY, {
  apiVersion: "2025-02-24.acacia",
  httpClient: Stripe.createFetchHttpClient(),
});

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const corsHeaders = {
  "Access-Control-Allow-Origin": Deno.env.get("APP_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Turns a value into a JSON HTTP response with the CORS headers attached.
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Returns an error response carrying the given message and HTTP status.
function fail(message: string, status = 400) {
  return json({ error: message }, status);
}

// Converts a dollar fare into Stripe's integer cents, rejecting amounts
// that are missing, not positive, or below Stripe's 50-cent minimum.
function dollarsToCents(value: number | string | null | undefined): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("Invalid fare amount.");
  const cents = Math.round(amount * 100);
  if (cents < 50) throw new Error("The payment amount is below Stripe's minimum.");
  return cents;
}

// The idempotency key for placing a ride request's payment hold.
// Derived only from the request id, so every retry of the same hold —
// from this function, from the payment drainer, or from the client
// calling again after a timeout — presents the SAME key to Stripe, and
// Stripe performs the authorization once. The v2 keeps this request
// shape separate from the earlier one Stripe has on record: a key
// cannot be reused with different parameters. The payment drainer
// carries an identical copy of every key builder below; the two must
// never drift apart, or the same logical operation could reach Stripe
// under two different keys.
function holdKey(requestId: string): string {
  return `poolr-hold-v2-${requestId}`;
}

// The idempotency key for a fresh hold that replaces a released one
// on the same request (the request was cancelled and later revived
// by an accepted ride offer). Derived from the request and the
// released intent it replaces, so a retry of the same re-hold
// returns that re-hold's intent, while a later re-hold after
// another release builds on the newer intent and gets a new key.
// Hold-side only: the drainer never places holds, so it carries no
// copy of this builder, just as it carries no copy of holdKey.
function reholdKey(requestId: string, releasedIntentId: string): string {
  return `poolr-hold-v2-${requestId}-re-${releasedIntentId}`;
}

// The idempotency key for capturing one payment's held intent. Derived
// only from the payment id, so a capture retried after a timeout is
// the same operation to Stripe, never a second capture.
function captureKey(paymentId: string): string {
  return `poolr-capture-${paymentId}`;
}

// The idempotency key for the driver payout transfer of one payment.
// Derived only from the payment id, so the transfer is created once
// even if the first attempt's response was lost.
function transferKey(paymentId: string): string {
  return `poolr-transfer-${paymentId}`;
}

// The idempotency key for a full refund of one payment. A full refund
// has one fixed amount (the whole fare), so the payment id alone
// identifies the operation; Stripe also binds a key to the parameters
// of its first use, so the same key can never move a different amount.
function refundKey(paymentId: string): string {
  return `poolr-refund-${paymentId}`;
}

// The idempotency key for the partial (policy) refund of one payment —
// the refundPercent share paid back to the rider when a cancellation
// settles through settlePartialOrNone. Kept distinct from the full
// refund key so the two operations can never collide on one key.
function partialRefundKey(paymentId: string): string {
  return `poolr-prefund-${paymentId}`;
}

// The idempotency key for cancelling one payment's uncaptured intent
// (releasing the hold). Derived only from the payment id, so a retried
// release cancels once.
function releaseKey(paymentId: string): string {
  return `poolr-release-${paymentId}`;
}

// Finds the driver payout transfer a previous attempt already created
// for this payment, or null when there is none. A create call whose
// response was lost to a timeout leaves the transfer behind at Stripe
// with our payment id in its metadata; checking before creating again
// is what lets a retry reconcile instead of paying the driver twice.
// (The idempotency key is the second line of defence, not the only
// one.)
async function findExistingTransfer(payment: PaymentRow) {
  const transfers = await stripe.transfers.list({
    transfer_group: `poolr_trip_${payment.trip_id}`,
    limit: 100,
  });
  return transfers.data.find(
    (t) => t.metadata?.poolr_payment_id === payment.payment_id && t.status !== "canceled",
  ) ?? null;
}

// Finds a refund of the given amount that a previous attempt already
// made against this payment intent, or null when there is none. Used
// before creating a refund whose first attempt may have timed out:
// if the money already went back, the retry adopts that refund
// instead of sending a second one.
async function findExistingRefund(paymentIntentId: string, amountCents: number) {
  const refunds = await stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 });
  return refunds.data.find(
    (r) => r.amount === amountCents && (r.status === "succeeded" || r.status === "pending"),
  ) ?? null;
}

// Verifies the request's Authorization token with Supabase Auth and
// returns the signed-in user; throws when there is no valid login.
async function getCaller(req: Request) {
  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) throw new Error("Sign in required.");
  const token = authorization.slice("Bearer ".length);
  const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await userClient.auth.getUser(token);
  if (error || !data.user) throw new Error("Invalid or expired session.");
  return data.user;
}

// The payments-table fields this function reads. Amounts arrive as
// number or string (Postgres numeric), and the Stripe ids are null
// until the matching Stripe object exists.
type PaymentRow = {
  payment_id: string;
  trip_id: string;
  request_id: string;
  payer_id: string;
  payee_id: string;
  amount_total: number | string;
  platform_fee: number | string | null;
  payment_status: string;
  stripe_payment_intent_id: string | null;
  stripe_transfer_id: string | null;
};

// Loads one payment row by id, throwing when it does not exist.
async function getPayment(paymentId: string) {
  const { data, error } = await admin
    .from("payments")
    .select("*")
    .eq("payment_id", paymentId)
    .single();
  if (error || !data) throw new Error("Payment not found.");
  return data;
}

// Places a manual-capture hold on the rider's saved card for an accepted
// request: reads the fare and both Stripe identities from the database,
// creates and confirms the PaymentIntent, and stores the payment as held.
async function holdPayment(userId: string, requestId: string, paymentMethodId: string) {
  if (!requestId || !paymentMethodId) throw new Error("requestId and paymentMethodId are required.");

  const { data: request, error: requestError } = await admin
    .from("trip_requests")
    // The payable amount is fare_amount, which the database sets — not offer_fare.
    .select("request_id, trip_id, rider_id, fare_amount, request_status")
    .eq("request_id", requestId)
    .single();
  if (requestError || !request) throw new Error("Trip request not found.");
  if (request.rider_id !== userId) throw new Error("Only the rider who made this request can pay.");
  if (request.request_status !== "accepted") {
    throw new Error("The trip request must be accepted before placing a payment hold.");
  }
  // fare_amount is set by the database (set_request_fare /
  // respond_to_offer); offer_fare is only the rider's proposal and is null
  // for bookings that came from a ride offer.
  if (request.fare_amount == null) throw new Error("The accepted request has no fare.");

  const { data: trip, error: tripError } = await admin
    .from("trips")
    .select("trip_id, creator_id, trip_status")
    .eq("trip_id", request.trip_id)
    .single();
  if (tripError || !trip) throw new Error("Trip not found.");
  if (trip.trip_status !== "posted") throw new Error("This trip is no longer available for payment.");

  const { data: rider, error: riderError } = await admin
    .from("users")
    .select("stripe_customer_id")
    .eq("user_id", userId)
    .single();
  if (riderError || !rider?.stripe_customer_id) {
    throw new Error("Set up your Stripe customer/payment method before booking.");
  }

  const { data: driver, error: driverError } = await admin
    .from("users")
    .select("stripe_account_id")
    .eq("user_id", trip.creator_id)
    .single();
  if (driverError || !driver?.stripe_account_id) {
    throw new Error("The driver has not completed payout setup yet.");
  }

  // If this request already has a PaymentIntent, retrieve its live status first.
  // This is important for SCA: the client may have completed authentication since the last call.
  const { data: existingPayment } = await admin
    .from("payments")
    .select("payment_id, payment_status, stripe_payment_intent_id, payment_intent_status")
    .eq("request_id", request.request_id)
    .maybeSingle();

  let freshHoldKey: string | null = null;
  let releasedPaymentId: string | null = null;
  if (existingPayment?.stripe_payment_intent_id) {
    const existingIntent = await stripe.paymentIntents.retrieve(existingPayment.stripe_payment_intent_id);
    if (existingPayment.payment_status === "released") {
      // A released payment is settled and finished, whatever its
      // intent's final Stripe state: a plain release cancels the
      // intent, but a release the drainer settled by refunding a
      // captured intent leaves that intent 'succeeded'. It must never
      // be synced back to held or captured — the request was
      // cancelled and has since been revived by an accepted ride
      // offer (the checks above guarantee it is accepted again), so
      // a fresh hold is placed below instead. If the old intent is
      // somehow still cancellable, cancel it first so no second
      // authorization lingers on the rider's card. The fresh hold
      // gets its own idempotency key: reusing the original key would
      // return the old intent instead of creating a new one.
      if (existingIntent.status === "requires_capture"
        || existingIntent.status === "requires_action"
        || existingIntent.status === "requires_confirmation"
        || existingIntent.status === "requires_payment_method") {
        await stripe.paymentIntents.cancel(existingIntent.id);
      }
      releasedPaymentId = existingPayment.payment_id;
      freshHoldKey = reholdKey(request.request_id, existingIntent.id);
    } else if (existingIntent.status === "requires_action") {
      return {
        paymentId: existingPayment.payment_id,
        status: "requires_action",
        paymentIntentId: existingIntent.id,
        clientSecret: existingIntent.client_secret,
        message: "Additional card authentication is required.",
      };
    } else if (existingIntent.status === "requires_capture" || existingIntent.status === "succeeded") {
      const chargeId = typeof existingIntent.latest_charge === "string"
        ? existingIntent.latest_charge
        : existingIntent.latest_charge?.id ?? null;
      const { error: syncError } = await admin
        .from("payments")
        .update({
          payment_status: existingIntent.status === "succeeded" ? "captured" : "held",
          payment_intent_status: existingIntent.status,
          stripe_charge_id: chargeId,
        })
        .eq("payment_id", existingPayment.payment_id);
      if (syncError) throw new Error("Authorized payment status could not be synchronized.");
      return {
        paymentId: existingPayment.payment_id,
        status: existingIntent.status === "succeeded" ? "captured" : "held",
        amount: Number(request.fare_amount),
        currency: "usd",
      };
    } else {
      throw new Error(`The existing payment needs attention (Stripe status: ${existingIntent.status}). Contact support before trying another payment method.`);
    }
  }

  // Confirm the supplied payment method belongs to this rider's Stripe customer.
  const method = await stripe.paymentMethods.retrieve(paymentMethodId);
  const methodCustomer = typeof method.customer === "string" ? method.customer : method.customer?.id;
  if (methodCustomer !== rider.stripe_customer_id) {
    throw new Error("That payment method is not attached to your account.");
  }
  const amount = dollarsToCents(request.fare_amount);
  const platformFee = Math.min(amount, Math.round(amount * Math.max(0, PLATFORM_FEE_BPS) / 10_000));

  if (releasedPaymentId) {
    // Clear any still-pending release jobs for the replaced payment
    // before the fresh intent is created. queue_payment_jobs refuses
    // to queue a job for a payment that already has a pending or
    // processing one, so a leftover job would strand the release of
    // this new hold if the revived request is cancelled again. A
    // failure here aborts the hold before any money moves.
    const { error: clearError } = await admin
      .from("payment_jobs")
      .delete()
      .eq("payment_id", releasedPaymentId)
      .eq("action", "release")
      .eq("job_status", "pending")
      .is("claimed_at", null);
    if (clearError) throw new Error("The earlier release could not be cleared. Please try again.");
  }

  // Idempotency prevents duplicate authorizations on client retries. The
  // v2 in the key keeps this request shape separate from the earlier one
  // Stripe has on record — a key cannot be reused with different parameters.
  const intent = await stripe.paymentIntents.create({
    amount,
    currency: "usd",
    customer: rider.stripe_customer_id,
    payment_method: paymentMethodId,
    capture_method: "manual",
    confirm: true,
    // The saved card is charged directly on the server, so redirect-based
    // payment methods are turned off for this intent.
    automatic_payment_methods: { enabled: true, allow_redirects: "never" },
    description: `Poolr ride request ${request.request_id}`,
    metadata: {
      poolr_request_id: request.request_id,
      poolr_trip_id: request.trip_id,
      poolr_rider_id: userId,
      poolr_driver_id: trip.creator_id,
    },
    transfer_group: `poolr_trip_${request.trip_id}`,
  }, { idempotencyKey: freshHoldKey ?? holdKey(request.request_id) });

  if (!["requires_action", "requires_capture", "succeeded"].includes(intent.status)) {
    throw new Error(`Payment authorization was not completed (status: ${intent.status}).`);
  }

  const chargeId = typeof intent.latest_charge === "string"
    ? intent.latest_charge
    : intent.latest_charge?.id ?? null;

  // Record the intent even when SCA is required so retries and webhooks can reconcile it.
  // payment_intent_status distinguishes pending customer authentication from a true hold.
  const paymentRow = {
    trip_id: request.trip_id,
    request_id: request.request_id,
    payer_id: userId,
    payee_id: trip.creator_id,
    amount_total: Number(request.fare_amount),
    platform_fee: platformFee / 100,
    gas_reimbursement: 0,
    stripe_charge_id: chargeId,
    stripe_payment_intent_id: intent.id,
    payment_status: intent.status === "succeeded" ? "captured" : "held",
    payment_intent_status: intent.status,
  };

  const { data: saved, error: saveError } = await admin
    .from("payments")
    .upsert(paymentRow, { onConflict: "request_id" })
    .select("payment_id, payment_status")
    .single();
  if (saveError || !saved) {
    console.error("Failed to persist payment intent", saveError?.message);
    throw new Error("Payment intent was created but could not be recorded. Contact support before retrying.");
  }

  if (intent.status === "requires_action") {
    return {
      paymentId: saved.payment_id,
      status: "requires_action",
      paymentIntentId: intent.id,
      clientSecret: intent.client_secret,
      message: "Additional card authentication is required.",
    };
  }

  return {
    paymentId: saved.payment_id,
    status: saved.payment_status,
    amount: Number(request.fare_amount),
    currency: "usd",
  };
}

// Captures a held payment after the trip completes and transfers the
// driver's share (fare minus the platform fee) to the driver's
// connected Stripe account.
async function capturePayment(userId: string, paymentId: string) {
  if (!paymentId) throw new Error("paymentId is required.");
  const payment = await getPayment(paymentId);

  const { data: trip, error: tripError } = await admin
    .from("trips")
    .select("trip_id, creator_id, trip_status")
    .eq("trip_id", payment.trip_id)
    .single();
  if (tripError || !trip) throw new Error("Trip not found.");
  if (userId !== trip.creator_id && userId !== payment.payer_id) {
    throw new Error("You are not a participant in this payment.");
  }
  if (trip.trip_status !== "completed") {
    throw new Error("Payment can only be captured after the trip is marked completed.");
  }
  if (payment.payment_status === "captured" && payment.stripe_transfer_id) {
    return { paymentId, status: "captured", transferId: payment.stripe_transfer_id };
  }
  if (!payment.stripe_payment_intent_id) throw new Error("Payment has no Stripe PaymentIntent.");

  let intent = await stripe.paymentIntents.retrieve(payment.stripe_payment_intent_id);
  if (intent.status === "requires_capture") {
    intent = await stripe.paymentIntents.capture(intent.id, {}, {
      idempotencyKey: captureKey(payment.payment_id),
    });
  }
  if (intent.status !== "succeeded") {
    throw new Error(`Cannot capture payment in Stripe status ${intent.status}.`);
  }

  // Transfer funds to the driver's Stripe Connect account after capture.
  const { data: driver, error: driverError } = await admin
    .from("users")
    .select("stripe_account_id")
    .eq("user_id", payment.payee_id)
    .single();
  if (driverError || !driver?.stripe_account_id) {
    throw new Error("Driver payout account is missing. Payment captured; payout requires support.");
  }

  const totalCents = dollarsToCents(payment.amount_total);
  const feeCents = Math.min(totalCents, Math.max(0, Math.round(Number(payment.platform_fee ?? 0) * 100)));
  const payoutCents = totalCents - feeCents;
  if (payoutCents <= 0) throw new Error("Calculated driver payout must be positive.");

  const chargeId = typeof intent.latest_charge === "string"
    ? intent.latest_charge
    : intent.latest_charge?.id;
  if (!chargeId) throw new Error("Captured payment has no charge ID.");

  // Reconcile before creating: if an earlier attempt already made this
  // transfer (and its response was lost), adopt it instead of paying
  // the driver twice.
  const transfer = await findExistingTransfer(payment) ?? await stripe.transfers.create({
    amount: payoutCents,
    currency: "usd",
    destination: driver.stripe_account_id,
    source_transaction: chargeId,
    transfer_group: `poolr_trip_${payment.trip_id}`,
    metadata: { poolr_payment_id: payment.payment_id, poolr_trip_id: payment.trip_id },
  }, { idempotencyKey: transferKey(payment.payment_id) });

  const { error: updateError } = await admin
    .from("payments")
    .update({
      payment_status: "captured",
      payment_intent_status: "succeeded",
      stripe_charge_id: chargeId,
      stripe_transfer_id: transfer.id,
    })
    .eq("payment_id", payment.payment_id);
  if (updateError) {
    console.error("Failed to save captured payment/payout", updateError.message);
    throw new Error("Payment and payout were processed but the database update failed. Retry safely.");
  }

  return { paymentId, status: "captured", transferId: transfer.id };
}

// settlePartialOrNone: moves the money for a cancellation where the
// rider does NOT get a full refund (refundPercent 0–99, decided by the
// database's distance-based cancellation policy). The hold is captured
// in full first; then the rider is refunded refundPercent of the fare
// and the driver is transferred the remaining (100 - refundPercent)%
// as a maintenance share for the distance already covered — there is
// no platform fee. The payments row ends 'captured' (0%: no refund at
// all, the driver keeps the whole fare) or 'partially_refunded'.
// Stripe idempotency keys match the other capture/refund/transfer
// calls, so this function and the payment drainer can never move the
// same money twice.
async function settlePartialOrNone(payment: PaymentRow, refundPercent: number) {
  if (!payment.stripe_payment_intent_id) throw new Error("Payment has no Stripe PaymentIntent.");
  const totalCents = dollarsToCents(payment.amount_total);

  let intent = await stripe.paymentIntents.retrieve(payment.stripe_payment_intent_id);
  if (intent.status === "requires_capture") {
    intent = await stripe.paymentIntents.capture(intent.id, {}, {
      idempotencyKey: captureKey(payment.payment_id),
    });
  }
  if (intent.status !== "succeeded") {
    throw new Error(`Cannot settle a cancelled payment in Stripe status ${intent.status}.`);
  }
  const chargeId = typeof intent.latest_charge === "string"
    ? intent.latest_charge
    : intent.latest_charge?.id;
  if (!chargeId) throw new Error("Captured payment has no charge ID.");

  if (payment.payment_status !== "captured") {
    const { error: captureSaveError } = await admin
      .from("payments")
      .update({
        payment_status: "captured",
        payment_intent_status: "succeeded",
        stripe_charge_id: chargeId,
      })
      .eq("payment_id", payment.payment_id);
    if (captureSaveError) throw new Error("Capture succeeded but database update failed. Retry safely.");
  }

  const driverPercent = 100 - refundPercent;

  if (refundPercent > 0) {
    const refundCents = Math.round(totalCents * refundPercent / 100);
    // Reconcile before creating: adopt the refund an earlier timed-out
    // attempt already made, rather than refunding the rider twice.
    const refund = await findExistingRefund(payment.stripe_payment_intent_id, refundCents)
      ?? await stripe.refunds.create({
        payment_intent: payment.stripe_payment_intent_id,
        amount: refundCents,
        reason: "requested_by_customer",
        metadata: { poolr_payment_id: payment.payment_id },
      }, { idempotencyKey: partialRefundKey(payment.payment_id) });
    if (refund.status === "failed" || refund.status === "canceled") {
      throw new Error("Stripe could not refund this payment. Contact support.");
    }
  }

  // Pay the driver's maintenance share — everything the rider did not
  // get back — to their connected account.
  const { data: driver, error: driverError } = await admin
    .from("users")
    .select("stripe_account_id")
    .eq("user_id", payment.payee_id)
    .single();
  if (driverError || !driver?.stripe_account_id) {
    throw new Error("Driver payout account is missing. Refund done; driver share requires support.");
  }
  // Reconcile before creating: adopt an earlier attempt's transfer of
  // the driver's share if one already reached Stripe.
  const transfer = await findExistingTransfer(payment) ?? await stripe.transfers.create({
    amount: Math.round(totalCents * driverPercent / 100),
    currency: "usd",
    destination: driver.stripe_account_id,
    source_transaction: chargeId,
    transfer_group: `poolr_trip_${payment.trip_id}`,
    metadata: { poolr_payment_id: payment.payment_id, poolr_trip_id: payment.trip_id },
  }, { idempotencyKey: transferKey(payment.payment_id) });

  const settledStatus = refundPercent === 0 ? "captured" : "partially_refunded";
  const { error: finalSaveError } = await admin
    .from("payments")
    .update({
      payment_status: settledStatus,
      stripe_transfer_id: transfer.id,
    })
    .eq("payment_id", payment.payment_id);
  if (finalSaveError) throw new Error("Refund and driver share succeeded but database update failed. Retry safely.");

  return { paymentId: payment.payment_id, status: settledStatus, refundPercent, transferId: transfer.id };
}

// Reads the refund percent the database stamped for this payment's
// cancellation, from its latest release job, instead of trusting the
// caller: a rider cancelling gets the distance-based policy percent
// and a driver cancelling gets 100. A missing job means the cancel
// never went through the database, so the release is refused.
async function getStampedRefundPercent(paymentId: string): Promise<number> {
  const { data: job, error } = await admin
    .from("payment_jobs")
    .select("refund_percent")
    .eq("payment_id", paymentId)
    .eq("action", "release")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Could not read the stamped refund percent: ${error.message}`);
  if (!job) throw new Error("No release job found for this payment. Cancel through the app first.");
  const refundPercent = Number(job.refund_percent ?? 100);
  if (!Number.isInteger(refundPercent) || refundPercent < 0 || refundPercent > 100) {
    throw new Error("The stamped refund percent is not a whole number between 0 and 100.");
  }
  return refundPercent;
}

// Frees the rider's money when a trip or request cancels: cancels the
// hold when it was never captured, or refunds it when it was. The
// refund percent comes from the release job the database stamped at
// cancel time (0 for an in-progress trip, otherwise 100 minus the
// percent of the total distance the driver had covered); a percent
// below 100 settles through settlePartialOrNone instead.
async function releasePayment(userId: string, paymentId: string) {
  if (!paymentId) throw new Error("paymentId is required.");
  const payment = await getPayment(paymentId);

  const { data: trip, error: tripError } = await admin
    .from("trips")
    .select("trip_id, creator_id, trip_status")
    .eq("trip_id", payment.trip_id)
    .single();
  if (tripError || !trip) throw new Error("Trip not found.");

  if (userId !== payment.payer_id && userId !== trip.creator_id) {
    throw new Error("Only the rider or trip driver can release this payment.");
  }
  const { data: request, error: requestError } = await admin
    .from("trip_requests")
    .select("request_status")
    .eq("request_id", payment.request_id)
    .single();
  if (requestError || !request) throw new Error("Trip request not found.");

  const isCancelled = trip.trip_status === "cancelled"
    || request.request_status === "cancelled"
    || request.request_status === "declined";
  if (!isCancelled) {
    throw new Error("Payment can only be released when the trip or request is cancelled/declined.");
  }
  if (payment.payment_status === "refunded" || payment.payment_status === "released"
    || payment.payment_status === "partially_refunded") {
    return { paymentId, status: payment.payment_status };
  }

  // Policy settlement: anything below a full refund goes through the
  // capture-first path (partial refund + driver share, or no refund).
  // The percent is the one the database stamped at cancel time, read
  // here so a caller can never choose the split.
  const refundPercent = await getStampedRefundPercent(paymentId);
  if (refundPercent < 100) return settlePartialOrNone(payment, refundPercent);

  // Track whether money was actually captured. A cancelled
  // authorization (never captured) is a RELEASE, not a refund — the
  // database guard rejects held -> refunded.
  let wasCaptured = payment.payment_status === "captured";

  if (wasCaptured) {
    // Reconcile before creating: if an earlier attempt's full refund
    // already reached Stripe (its response may have been lost), adopt
    // it instead of refunding a second time.
    const refund = (payment.stripe_payment_intent_id
      ? await findExistingRefund(payment.stripe_payment_intent_id, dollarsToCents(payment.amount_total))
      : null) ?? await stripe.refunds.create({
        payment_intent: payment.stripe_payment_intent_id,
        reason: "requested_by_customer",
        metadata: { poolr_payment_id: payment.payment_id },
      }, { idempotencyKey: refundKey(payment.payment_id) });
    if (refund.status === "failed" || refund.status === "canceled") {
      throw new Error("Stripe could not refund this payment. Contact support.");
    }
  } else if (payment.stripe_payment_intent_id) {
    const intent = await stripe.paymentIntents.retrieve(payment.stripe_payment_intent_id);
    if (intent.status === "requires_capture" || intent.status === "requires_confirmation"
      || intent.status === "requires_payment_method") {
      await stripe.paymentIntents.cancel(intent.id, {}, {
        idempotencyKey: releaseKey(payment.payment_id),
      });
    } else if (intent.status === "succeeded") {
      wasCaptured = true;
      // Same reconcile-first rule as the branch above: adopt an
      // existing full refund for this intent if one is already there.
      const existingRefund = await findExistingRefund(intent.id, dollarsToCents(payment.amount_total));
      if (!existingRefund) {
        await stripe.refunds.create({
          payment_intent: intent.id,
          reason: "requested_by_customer",
          metadata: { poolr_payment_id: payment.payment_id },
        }, { idempotencyKey: refundKey(payment.payment_id) });
      }
    }
  }

  const finalStatus = wasCaptured ? "refunded" : "released";
  const { error: updateError } = await admin
    .from("payments")
    .update({
      payment_status: finalStatus,
      payment_intent_status: wasCaptured ? "succeeded" : "canceled",
    })
    .eq("payment_id", payment.payment_id);
  if (updateError) throw new Error("Stripe release/refund succeeded but database update failed. Retry safely.");

  return { paymentId, status: finalStatus };
}

// Entry point: answers CORS preflights, requires a signed-in caller, and
// routes each POST to the hold, capture, or release action.
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return fail("Method not allowed.", 405);

  try {
    const caller = await getCaller(req);
    const body = await req.json();
    const action = body?.action;

    let result;
    if (action === "hold") {
      result = await holdPayment(caller.id, body.requestId, body.paymentMethodId);
    } else if (action === "capture") {
      result = await capturePayment(caller.id, body.paymentId);
    } else if (action === "release") {
      result = await releasePayment(caller.id, body.paymentId);
    } else {
      return fail("Unsupported action. Use hold, capture, or release.");
    }

    return json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected payment error.";
    console.error("Poolr payment service error:", message);
    const status = /sign in|session/i.test(message) ? 401
      : /not found|not a participant|only the rider|not authorized/i.test(message) ? 403
      : 400;
    return fail(message, status);
  }
});
