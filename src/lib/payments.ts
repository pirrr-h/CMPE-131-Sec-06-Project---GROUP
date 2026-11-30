// Client helpers for the payment-service Edge Function.
// Every call goes through supabase.functions.invoke, which attaches the
// signed-in user's JWT automatically — the function trusts only that
// token and reads amounts, identities, and refund percents from the
// database, never from the request body.
import { supabase } from './supabase'

export interface HoldResult {
  paymentId: string
  status: string
  amount?: number
  currency?: string
  paymentIntentId?: string
  clientSecret?: string
  message?: string
}

export interface CaptureResult {
  paymentId: string
  status: string
  transferId?: string
}

type PaymentRequest =
  | { action: 'hold'; requestId: string; paymentMethodId: string }
  | { action: 'capture'; paymentId: string }

// Sends one action to payment-service, unwrapping the function's own
// error message from the response body when the invoke fails.
async function callPayment<T>(body: PaymentRequest): Promise<T> {
  const { data, error } = await supabase.functions.invoke('payment-service', { body })
  if (error) {
    let message = error.message
    const ctx = (error as { context?: Response }).context
    if (ctx && typeof ctx.clone === 'function') {
      try {
        const parsed = (await ctx.clone().json()) as {
          error?: unknown
          message?: unknown
        } | null
        const detail = [parsed?.error, parsed?.message].find(
          (value): value is string =>
            typeof value === 'string' && value !== '',
        )
        if (detail) message = detail
      } catch {
        // keep the generic message
      }
    }
    throw new Error(message)
  }
  if (data == null) throw new Error('Empty response from payment service.')
  return data as T
}

// Places (or resumes) the manual-capture hold on the rider's saved card
// for an accepted request. Only the rider who made the request may call
// it. A result with status "requires_action" needs the returned
// clientSecret confirmed with Stripe.js, then one more call to sync.
export function placeHold(requestId: string, paymentMethodId: string) {
  return callPayment<HoldResult>({ action: 'hold', requestId, paymentMethodId })
}

// Captures a held payment after its trip is completed, transferring the
// driver's share to their payout account. Either participant may call it;
// repeat calls are safe (an already-captured payment returns as-is).
export function capturePayment(paymentId: string) {
  return callPayment<CaptureResult>({ action: 'capture', paymentId })
}

// Reads the app_settings flag that decides whether payment holds are
// collected at all (app_settings stores flags as the text 'true' in its
// value column, keyed by its key column — the column names are literally
// 'key' and 'value'). Any read problem answers false, preserving the
// no-payment flow — but the problem is logged, so a flag that never
// turns on is diagnosable instead of silent.
export async function paymentHoldRequired(): Promise<boolean> {
  const { data, error } = await supabase
    .from('app_settings')
    .select('value')
    .eq('key', 'require_payment_hold')
    .maybeSingle()
  if (error) {
    console.error('require_payment_hold read failed:', error.message)
    return false
  }
  if (!data) {
    console.warn('require_payment_hold setting is missing or unreadable.')
    return false
  }
  return (data as { value?: string }).value === 'true'
}
