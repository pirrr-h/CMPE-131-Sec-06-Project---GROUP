// Payment-setup gates for the trip flows. A rider with no saved
// card can never be charged, so no fare can be held for their trip;
// a driver with no finished payout setup can never be paid. Both
// flows therefore check setup BEFORE the trip action and stop with
// a message when it is missing. Each check returns null when the
// user may proceed, or the exact message to show when they may
// not — including when the check itself fails, because "required"
// means an unverified user does not get through either.
import { getDriverStatus, getRiderStatus } from './stripeOnboarding'

// Returns null when the signed-in rider has a saved card (so a
// fare hold can be placed), otherwise the message blocking the
// ride request. The check is positive — only a non-empty string
// id lets the rider through — because the status comes from an
// Edge Function response: a missing or renamed field reads as
// undefined at runtime no matter what the type promises, and an
// empty string is not a usable card either.
export async function riderPaymentBlocker(): Promise<string | null> {
  try {
    const status = await getRiderStatus()
    const id = status?.paymentMethodId
    return typeof id === 'string' && id.length > 0
      ? null
      : 'Payment method required — add a card on the Payments page before requesting a ride.'
  } catch (e) {
    console.error('riderPaymentBlocker: status check failed', e)
    return 'Could not verify your payment method. Please try again.'
  }
}

// Returns null when the signed-in driver's payout account is fully
// set up (so a captured fare can reach them), otherwise the
// message blocking the publish. Only an exact true lets the
// driver through (the function computes accountReady as
// chargesEnabled && payoutsEnabled, so a started-but-unfinished
// account already reads false — this just refuses to be talked
// out of it by an odd response shape).
export async function driverPayoutBlocker(): Promise<string | null> {
  try {
    const status = await getDriverStatus()
    return status?.accountReady === true
      ? null
      : 'Payout setup required — finish your payout setup on the Payments page before publishing a trip.'
  } catch (e) {
    console.error('driverPayoutBlocker: status check failed', e)
    return 'Could not verify your payout setup. Please try again.'
  }
}
