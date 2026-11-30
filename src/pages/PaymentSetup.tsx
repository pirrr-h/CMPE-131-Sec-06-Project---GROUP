// Payments settings page: rider card + driver payouts, each shown
// only to the accounts it applies to. A rider-only account never
// sees driver payout onboarding (payouts are how drivers receive
// earnings; refunds go back to the rider's card and never touch a
// payout account), and a driver-only account never sees the rider
// card section (drivers are never charged through Poolr). Accounts
// with role "both" or "admin" see the two sections. The profile
// comes down as a prop from App (which already loads it), so the
// gating is settled on the first render — no loading window where
// both sections flash in. A null profile (no row found) renders
// both sections, the page's previous behavior; each section is
// scoped to the signed-in user either way.
import { Container } from 'react-bootstrap'
import DriverPayoutSetup from '../components/DriverPayoutSetup'
import RiderCardSetup from '../components/RiderCardSetup'
import type { Profile } from '../lib/useProfile'

// Renders the Payments page, gating each section by the user's
// role as described in the file header.
export default function PaymentSetup({
  userId,
  profile,
}: {
  userId: string
  profile: Profile | null
}) {
  const canRide = !profile || profile.role !== 'driver'
  const canDrive = !profile || profile.role !== 'rider'
  return (
    <Container className="py-4">
      <h2 className="mb-3">Payments</h2>
      {canRide && <RiderCardSetup userId={userId} />}
      {canDrive && <DriverPayoutSetup userId={userId} />}
    </Container>
  )
}
