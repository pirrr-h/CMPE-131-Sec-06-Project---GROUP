// TripPaymentCard — the money step for one accepted request.
//
// Renders nothing unless app_settings.require_payment_hold is on, so
// the app behaves exactly as before until the flag is flipped. When it
// is on:
//   - Rider, no payment yet: a Confirm payment button that places the
//     hold on their saved card (payment-service "hold"). If Stripe
//     asks for card authentication, the button completes it with
//     Stripe.js and then re-calls hold to sync the final state.
//   - A payment row recorded while authentication is still pending
//     (payment_intent_status "requires_action") is NOT a hold yet:
//     the rider gets the Confirm button again to resume it.
//   - A released payment on an accepted request (the request was
//     cancelled, its hold was released, and the request later came
//     back as accepted through a ride offer): the rider gets the
//     Confirm button again to place a fresh hold.
//   - Driver, no payment yet: a note that the rider has not paid yet.
//   - Payment held, trip not completed: a "payment held" note.
//   - Payment held, trip completed: a Release payment button
//     (payment-service "capture") for either participant.
//   - Payment captured: a Paid badge.
// Cancelling needs no button here: the database stamps a release job
// when a trip or request cancels, and the payment drainer settles it
// within a minute at the stamped refund percent.
import { useEffect, useState } from 'react'
import { Alert, Badge, Button, Spinner } from 'react-bootstrap'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { capturePayment, paymentHoldRequired, placeHold } from '../lib/payments'
import { getRiderStatus } from '../lib/stripeOnboarding'
import { getStripe } from '../lib/stripe'

interface PaymentRow {
  payment_id: string
  payment_status: string
  payment_intent_status: string | null
}

interface RequestRow {
  trip_id: string
  request_status: string
  fare_amount: number | null
}

// Renders the payment state and the next payment action for one
// accepted request, from the perspective of the given viewer.
export default function TripPaymentCard({
  requestId,
  viewer,
}: {
  requestId: string
  viewer: 'rider' | 'driver'
}) {
  const [enabled, setEnabled] = useState(false)
  const [loading, setLoading] = useState(true)
  const [payment, setPayment] = useState<PaymentRow | null>(null)
  const [request, setRequest] = useState<RequestRow | null>(null)
  const [tripStatus, setTripStatus] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // When the parent swaps in a different request, drop the previous
  // request's state during render (React's render-adjustment
  // pattern) so the card can never show one request's payment while
  // acting on another.
  const [shownRequestId, setShownRequestId] = useState(requestId)
  if (shownRequestId !== requestId) {
    setShownRequestId(requestId)
    setEnabled(false)
    setLoading(true)
    setPayment(null)
    setRequest(null)
    setTripStatus(null)
    setError('')
    setNotice('')
  }

  // Loads the flag, the request, its trip's status, and any payment
  // already recorded for the request.
  useEffect(() => {
    let cancelled = false
    paymentHoldRequired()
      .then((on) => {
        if (cancelled || !on) {
          if (!cancelled) setLoading(false)
          return null
        }
        if (!cancelled) setEnabled(true)
        return supabase
          .from('trip_requests')
          .select('trip_id, request_status, fare_amount')
          .eq('request_id', requestId)
          .single()
      })
      .then(async (res) => {
        if (cancelled || !res) return
        if (res.error || !res.data) {
          setLoading(false)
          return
        }
        const req = res.data as RequestRow
        setRequest(req)
        const [tripRes, payRes] = await Promise.all([
          supabase.from('trips').select('trip_status').eq('trip_id', req.trip_id).single(),
          supabase
            .from('payments')
            .select('payment_id, payment_status, payment_intent_status')
            .eq('request_id', requestId)
            .maybeSingle(),
        ])
        if (cancelled) return
        if (!tripRes.error && tripRes.data) {
          setTripStatus((tripRes.data as { trip_status: string }).trip_status)
        }
        if (!payRes.error && payRes.data) setPayment(payRes.data as PaymentRow)
        if (tripRes.error || payRes.error) {
          setError('Some payment details could not be loaded. Reload the page to try again.')
        }
        setLoading(false)
      })
      .catch(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [requestId])

  // Re-reads the payment row after a hold or capture so the card shows
  // the state the server actually recorded. A failed re-read keeps the
  // state already on screen instead of blanking the payment out.
  async function reloadPayment() {
    try {
      const { data, error } = await supabase
        .from('payments')
        .select('payment_id, payment_status, payment_intent_status')
        .eq('request_id', requestId)
        .maybeSingle()
      if (!error) setPayment((data as PaymentRow | null) ?? null)
    } catch {
      // A network-level failure keeps the state already on screen;
      // the next mount or action reloads again.
    }
  }

  // Runs one hold attempt and, when Stripe requires card
  // authentication, completes it with Stripe.js and calls hold once
  // more so the server syncs the intent's final state. The intent was
  // already confirmed server-side, so Stripe.js only has to handle
  // the authentication action (handleCardAction).
  async function runHold(paymentMethodId: string) {
    let result = await placeHold(requestId, paymentMethodId)
    if (result.status === 'requires_action') {
      if (!result.clientSecret) {
        throw new Error('Stripe asked for card authentication but sent no way to complete it. Please try again.')
      }
      const stripe = await getStripe()
      if (!stripe) throw new Error('Stripe.js failed to load.')
      const action = await stripe.handleCardAction(result.clientSecret)
      if (action.error) throw new Error(action.error.message ?? 'Card authentication failed.')
      try {
        result = await placeHold(requestId, paymentMethodId)
      } catch {
        throw new Error('Your card was authenticated, but finishing the payment failed. Tap Confirm payment again to finish.')
      }
    }
    return result
  }

  // Confirm payment button: finds the rider's saved card and places
  // the hold with it.
  async function handleConfirmPayment() {
    setError('')
    setNotice('')
    setBusy(true)
    try {
      const status = await getRiderStatus()
      if (!status.paymentMethodId) {
        setError('No saved card yet. Add one on the Payments page, then come back to confirm.')
        return
      }
      const result = await runHold(status.paymentMethodId)
      if (result.status === 'held') {
        setNotice('Payment confirmed — the fare is held on your card until the trip completes.')
      } else if (result.status === 'captured') {
        setNotice('Payment confirmed — the fare has been collected.')
      } else if (result.status === 'requires_action') {
        setError('Your card still needs authentication. Tap Confirm payment to try again.')
      } else {
        setError(`Payment is in state "${result.status}". ${result.message ?? ''}`.trim())
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Payment failed.')
    } finally {
      try {
        await reloadPayment()
      } finally {
        setBusy(false)
      }
    }
  }

  // Release payment button: captures the held fare now that the trip
  // is completed, paying the driver's share out to them.
  async function handleCapture() {
    if (!payment) return
    setError('')
    setNotice('')
    setBusy(true)
    try {
      const result = await capturePayment(payment.payment_id)
      if (result.status === 'captured') {
        setNotice(viewer === 'driver' ? 'Payment collected.' : 'Payment released to the driver.')
      } else {
        setError(`Payment is in state "${result.status}".`)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Capture failed.')
    } finally {
      try {
        await reloadPayment()
      } finally {
        setBusy(false)
      }
    }
  }

  if (!enabled || loading) {
    if (enabled && loading) {
      return (
        <p className="mt-2 mb-0">
          <Spinner animation="border" size="sm" /> Loading payment…
        </p>
      )
    }
    return null
  }

  if (!request || request.request_status !== 'accepted') return null

  const fare = request.fare_amount != null ? `$${Number(request.fare_amount).toFixed(2)}` : 'the fare'

  // A payment row saved while card authentication is still pending
  // reads "held" in payment_status but is not a hold yet — the
  // payment_intent_status field is what separates the two.
  const needsAuth =
    payment?.payment_status === 'held' &&
    payment?.payment_intent_status === 'requires_action'
  const isHeld = payment?.payment_status === 'held' && !needsAuth
  // Confirm (or resume) is offered only while the trip can still be
  // paid for: the trip is posted, and either there is no payment
  // yet, a failed attempt to retry, an authentication to finish, or
  // a released payment to replace with a fresh hold (a request that
  // was cancelled and later revived by an accepted ride offer).
  // Any other recorded state (refunded, …) is shown as text, never
  // as a fresh Confirm button.
  const canConfirm =
    viewer === 'rider' &&
    tripStatus === 'posted' &&
    (!payment || payment.payment_status === 'failed' || payment.payment_status === 'released' || needsAuth)

  return (
    <div className="mt-2">
      {error && <Alert variant="danger" className="py-2 mb-2">{error}</Alert>}
      {notice && <Alert variant="success" className="py-2 mb-2">{notice}</Alert>}

      {payment?.payment_status === 'captured' ? (
        <Badge bg="success">Paid</Badge>
      ) : isHeld ? (
        tripStatus === 'completed' ? (
          <Button size="sm" variant="success" disabled={busy} onClick={handleCapture}>
            {busy ? 'Working…' : viewer === 'driver' ? `Collect ${fare}` : `Release ${fare} to the driver`}
          </Button>
        ) : (
          <span className="text-muted" style={{ fontSize: '0.9em' }}>
            {viewer === 'rider'
              ? `Payment held — ${fare} is reserved on your card until the trip completes.`
              : `Payment held — the rider's ${fare} is reserved until the trip completes.`}
          </span>
        )
      ) : canConfirm ? (
        <span>
          <Button size="sm" variant="primary" disabled={busy} onClick={handleConfirmPayment}>
            {busy ? 'Working…' : `Confirm payment · ${fare}`}
          </Button>{' '}
          <Link to="/payments" style={{ fontSize: '0.9em' }}>Manage card</Link>
        </span>
      ) : needsAuth ? (
        <span className="text-muted" style={{ fontSize: '0.9em' }}>
          {viewer === 'rider'
            ? 'Your card still needs authentication, but this trip can no longer be paid for.'
            : 'Waiting for the rider to confirm payment.'}
        </span>
      ) : payment?.payment_status === 'released' && tripStatus === 'posted' ? (
        <span className="text-muted" style={{ fontSize: '0.9em' }}>
          Waiting for the rider to confirm payment.
        </span>
      ) : payment ? (
        <Badge bg="secondary">Payment {payment.payment_status.replace(/_/g, ' ')}</Badge>
      ) : tripStatus === 'posted' ? (
        <span className="text-muted" style={{ fontSize: '0.9em' }}>
          Waiting for the rider to confirm payment.
        </span>
      ) : (
        <span className="text-muted" style={{ fontSize: '0.9em' }}>
          No payment was collected for this trip.
        </span>
      )}
    </div>
  )
}
