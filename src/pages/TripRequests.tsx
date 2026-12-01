// TripRequests — the requests page, both directions.
//
// Driver side (the original page):
//   Lists every trip the signed-in driver has published, and under each
//   trip the seat requests riders have sent for it. Pending requests get
//   Accept / Decline buttons; everything else is shown as a status badge.
//   All data comes from the database functions built for exactly this:
//     - list_trip_requests(trip_id)  -> the requests on one of MY trips
//       (the function itself refuses if the trip is not the caller's).
//       Pickup privacy is handled inside it: a pending request shows only
//       the rider's approximate area; the exact pickup address unlocks
//       once the request is accepted.
//     - respond_to_request(request_id, accept) -> accept or decline.
//       Accepting is what later lets the rider place a payment hold
//       (payment-service requires an accepted request), and the function
//       enforces the trip's seat capacity, so over-accepting is refused
//       by the database, not by this page.
//   The trips themselves are read with the same query the Home
//   publish section uses.
//
// Rider side ("Requests I sent"):
//   The signed-in rider's own requests, from list_my_requests() —
//   route and driver labels (area strings until a request is
//   accepted, exact addresses after), status, fare. Each request is
//   presented as its TRIP — a card headed by the trip's route and
//   status with departure, seats and fare, mirroring how the driver
//   side above lists each published trip (Kyaw's direction,
//   2026-11-30: the rider's requested trip posted on this page just
//   like the driver's trips). Inside the card, per request:
//     - a pending or accepted request on a still-posted trip gets a
//       Cancel button (cancel_request, with a reason — required for
//       accepted requests; the database applies the refund policy
//       and frees the seat);
//     - an accepted request also mounts its TripPaymentCard.
//
// Rider side ("Offers for you"):
//   Ride offers drivers sent this rider, from list_my_offers() —
//   the driver-offers system on the ride_offers table, wired into
//   the app 2026-11-30. Pending offers get Accept / Decline
//   (respond_to_offer): accepting creates an accepted trip request
//   on the spot (and withdraws the rider's other pending offers for
//   the same route), so Accept runs the Wave 4 payment-setup gate
//   first, exactly like requesting a ride. Declined and withdrawn
//   offers are not shown.

import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Badge, Button, Card, ListGroup, Spinner } from 'react-bootstrap'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { riderPaymentBlocker } from '../lib/paymentSetup'
import type { Profile } from '../lib/useProfile'
import TripPaymentCard from '../components/TripPaymentCard'

interface Trip {
  trip_id: string
  trip_status: string
  departure_time: string
  available_seats: number
  origin_address: string
  destination_address: string
}

// One row of list_trip_requests(). Field names match the function's
// RETURNS TABLE exactly. rider_rating is null for a rider with no
// completed rated trips yet; pick_up_label is the approximate area until
// the request is accepted, then the exact pickup address.
interface TripRequestRow {
  request_id: string
  rider_id: string
  rider_name: string | null
  rider_rating: number | null
  seat_requested: number
  fare_amount: number | null
  request_status: string
  pick_up_label: string | null
  is_exact: boolean
  rider_reconfirmed: boolean
  rider_at_pickup: boolean
  created_at: string
}

// One row of list_my_requests() (the fields this page shows). Labels
// are area strings until the request is accepted, then exact addresses.
interface MyRequestRow {
  request_id: string
  trip_id: string
  request_status: string
  trip_status: string
  seat_requested: number
  fare_amount: number | string | null
  departure_time: string
  driver_name: string | null
  driver_rating: number | string | null
  vehicle_make: string | null
  vehicle_model: string | null
  origin_label: string | null
  destination_label: string | null
  cancel_reason: string | null
}

// One row of list_my_offers() (the fields this page shows): a ride
// offer a driver sent this rider. Areas are approximate until the
// offer is accepted, like everywhere else in the app.
interface OfferRow {
  offer_id: string
  trip_id: string
  route_id: string
  driver_name: string | null
  driver_rating: number | string | null
  vehicle_make: string | null
  vehicle_model: string | null
  departure_time: string
  available_seats: number
  origin_area: string | null
  destination_area: string | null
  origin_label: string | null
  destination_label: string | null
  offer_status: string
  created_at: string
}

// Badge colour per request status, matching the trip-status colours used
// elsewhere in the app.
function statusVariant(status: string): string {
  switch (status) {
    case 'accepted': return 'success'
    case 'pending': return 'warning'
    case 'declined': return 'secondary'
    case 'cancelled': return 'dark'
    case 'completed': return 'primary'
    default: return 'info'
  }
}

export default function TripRequests({
  userId,
  profile,
}: {
  userId: string
  profile: Profile | null
}) {
  // Role gates for the empty-state links, matching App.tsx: a
  // driver-only account is not offered the rider page and vice versa.
  const canDrive =
    profile?.role === 'driver' || profile?.role === 'both' || profile?.role === 'admin'
  const canRide =
    profile?.role === 'rider' || profile?.role === 'both' || profile?.role === 'admin'
  // Primitive stand-in for the profile object in effect dependencies:
  // the object identity can change on an auth refresh even when
  // nothing about the profile did, and depending on it directly
  // would reload the page's data each time.
  const profileKnown = profile !== null
  const [reloadKey, setReloadKey] = useState(0)
  const [trips, setTrips] = useState<Trip[]>([])
  // Requests grouped by trip_id, loaded with the trips.
  const [requestsByTrip, setRequestsByTrip] = useState<Record<string, TripRequestRow[]>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // The request_id currently being accepted/declined, so only its buttons spin.
  const [busyId, setBusyId] = useState<string | null>(null)
  // The signed-in rider's own requests (the "Requests I sent" section).
  const [myRequests, setMyRequests] = useState<MyRequestRow[]>([])
  // The request_id currently being cancelled on the rider side.
  const [myBusyId, setMyBusyId] = useState<string | null>(null)
  // A one-line success message (e.g. after a cancellation).
  const [notice, setNotice] = useState('')
  // Ride offers drivers sent this rider (the "Offers for you" section).
  const [offers, setOffers] = useState<OfferRow[]>([])
  // The offer_id currently being accepted/declined.
  const [offerBusyId, setOfferBusyId] = useState<string | null>(null)
  // loadMyRequests: (re)fetches the signed-in rider's own requests for
  // the "Requests I sent" section. Cancelled requests are filtered
  // out — once a request is cancelled it disappears (Kyaw's call,
  // 2026-12-01). The render sorts the rest so the current requests
  // (pending or accepted on a live trip — the ones the rider can
  // still act on, including withdrawing) come first.
  // Load generation: bumped whenever the effect cleans up (unmount
  // or user change), so a load started for an older session can
  // never write its results — or its error — into the new one.
  const loadGenRef = useRef(0)

  // Load sequence for "Requests I sent": bumped at the start of
  // every loadMyRequests call, so when two loads overlap in the
  // same session only the newest one's result (or error) is
  // applied — an older snapshot resolving late can never bring
  // back a request that was just cancelled.
  const myLoadSeqRef = useRef(0)

  const loadMyRequests = useCallback(async () => {
    const gen = loadGenRef.current
    const seq = ++myLoadSeqRef.current
    const { data, error } = await supabase.rpc('list_my_requests')
    if (gen !== loadGenRef.current) return
    if (seq !== myLoadSeqRef.current) return
    if (error) {
      setError(error.message)
      return
    }
    const rows = (data as MyRequestRow[]) ?? []
    setMyRequests(rows.filter((r) => r.request_status !== 'cancelled'))
  }, [])

  // loadOffers: (re)fetches the ride offers sent to the signed-in
  // rider for the "Offers for you" section. Declined and withdrawn
  // offers are filtered out — they are finished business; pending
  // offers carry the Accept / Decline buttons and accepted ones stay
  // visible as a record next to the request they created.
  const loadOffers = useCallback(async () => {
    const gen = loadGenRef.current
    const { data, error } = await supabase.rpc('list_my_offers')
    if (gen !== loadGenRef.current) return
    if (error) {
      setError(error.message)
      return
    }
    const rows = (data as OfferRow[]) ?? []
    setOffers(
      rows.filter(
        (o) => o.offer_status === 'pending' || o.offer_status === 'accepted',
      ),
    )
  }, [])

  // loadRequests: (re)fetches the request list for one trip. Called on
  // first load for every trip, and again for a single trip after an
  // accept/decline so the row's status updates in place.
  const loadRequests = useCallback(async (tripId: string) => {
    const gen = loadGenRef.current
    const { data, error } = await supabase.rpc('list_trip_requests', { p_trip_id: tripId })
    if (gen !== loadGenRef.current) return
    if (error) {
      setError(error.message)
      return
    }
    setRequestsByTrip((prev) => ({ ...prev, [tripId]: (data as TripRequestRow[]) ?? [] }))
  }, [])

  // First load: the rider's own requests and the driver's trips load in
  // parallel — neither waits for or is blocked by the other, so a trips
  // query error cannot leave the rider section empty. The driver's
  // trips use the same select as the Home publish section, then each trip's
  // requests load.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        // Each side loads only when the account's role uses it (or
        // while the profile is still unknown). The catch on mine
        // keeps its rejection handled even if the trips load throws
        // first and mine is never awaited.
        const mine = (canRide || !profileKnown)
          ? Promise.all([loadMyRequests(), loadOffers()]).catch((err) => {
              if (!cancelled) {
                setError(err instanceof Error ? err.message : 'Could not load your requests.')
              }
            })
          : Promise.resolve()
        if (canDrive || !profileKnown) {
          const { data, error } = await supabase
            .from('trips')
            .select('trip_id, trip_status, departure_time, available_seats, origin_address, destination_address')
            .eq('creator_id', userId)
            .neq('trip_status', 'cancelled')
            .order('departure_time', { ascending: false })
          if (cancelled) return
          if (error) {
            setError(error.message)
          } else {
            const list = (data as Trip[]) ?? []
            setTrips(list)
            await Promise.all(list.map((t) => loadRequests(t.trip_id)))
          }
        }
        await mine
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load your trips and requests.')
        }
      } finally {
        // The spinner must clear even if a load rejected, or the
        // page sits on "Loading…" forever.
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
      loadGenRef.current += 1
    }
  }, [userId, loadRequests, loadMyRequests, loadOffers, canDrive, canRide, profileKnown, reloadKey])

  // respond: the Accept / Decline buttons. Calls respond_to_request with
  // the driver's session (the function checks the caller owns the trip),
  // then reloads that trip's requests so the new status shows.
  async function respond(tripId: string, requestId: string, accept: boolean) {
    setError('')
    setNotice('')
    setBusyId(requestId)
    try {
      const { error } = await supabase.rpc('respond_to_request', {
        p_request_id: requestId,
        p_accept: accept,
      })
      if (error) {
        setError(error.message)
        return
      }
      await loadRequests(tripId)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the request.')
    } finally {
      // Always release the row's buttons, even if the call or the
      // reload threw — otherwise they stay disabled for good.
      setBusyId(null)
    }
  }

  // respondToOffer: the Accept / Decline buttons on one ride offer.
  // Accepting runs the same payment-setup gate as requesting a ride
  // (Wave 4, always on): respond_to_offer creates an ACCEPTED
  // request on the spot, so the rider must already have a card saved
  // for the hold that follows. The database function re-checks the
  // offer is still pending, the trip is still open and the seats
  // still fit; on accept it also withdraws the rider's other pending
  // offers for the same route. Both lists reload in the finally
  // block, success or failure — the new request appears under
  // "Requests I sent", a failed answer (say the driver withdrew the
  // offer a moment ago) refreshes instead of leaving a stale button,
  // and a reload failure can never be misreported as the answer
  // itself failing after it already went through.
  async function respondToOffer(offer: OfferRow, accept: boolean) {
    setError('')
    setNotice('')
    setOfferBusyId(offer.offer_id)
    try {
      if (accept) {
        const paymentBlocker = await riderPaymentBlocker()
        if (paymentBlocker) {
          setError(paymentBlocker)
          return
        }
      }
      const { error } = await supabase.rpc('respond_to_offer', {
        p_offer_id: offer.offer_id,
        p_accept: accept,
      })
      if (error) {
        setError(error.message)
        return
      }
      setNotice(
        accept
          ? 'Offer accepted — your request is confirmed below. Complete the payment hold on it to secure your seat.'
          : 'Offer declined.',
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not answer the offer.')
    } finally {
      try {
        await Promise.all([loadOffers(), loadMyRequests()])
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not reload.')
      } finally {
        setOfferBusyId(null)
      }
    }
  }

  // cancelMine: the Cancel button on one of the rider's own requests.
  // Asks for a reason first (the database requires one for an accepted
  // request), then calls cancel_request — it frees the seat and queues
  // the refund-policy release job for any held payment, so a paid hold
  // comes back through the drainer at the policy percent. On success
  // the card is removed from the list immediately (the database has
  // already cancelled it), so it disappears even if the reload below
  // fails. The list is reloaded in the finally block, success or
  // failure, so a row whose status changed since the page loaded
  // (e.g. the driver accepted it, which makes a reason mandatory)
  // refreshes instead of failing the same way on every retry.
  async function cancelMine(req: MyRequestRow) {
    const reason = window.prompt('Reason for cancelling this request (the driver will see it):', '')
    if (reason === null) return
    if (req.request_status === 'accepted' && reason.trim() === '') {
      setError('A reason is required to cancel an accepted request.')
      return
    }
    if (reason.trim().length > 200) {
      setError('Please keep the reason under 200 characters.')
      return
    }
    setError('')
    setNotice('')
    setMyBusyId(req.request_id)
    try {
      const { error } = await supabase.rpc('cancel_request', {
        p_request_id: req.request_id,
        p_reason: reason.trim() === '' ? null : reason.trim(),
      })
      if (error) setError(error.message)
      else {
        setMyRequests((prev) => prev.filter((r) => r.request_id !== req.request_id))
        setNotice('Request cancelled. If a card hold was placed, it will be released automatically.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel the request.')
    } finally {
      // The nested finally guarantees the busy state clears even if
      // the reload itself throws; a reload failure is shown, not
      // left as an unhandled rejection.
      try {
        await loadMyRequests()
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not reload your requests.')
      } finally {
        setMyBusyId(null)
      }
    }
  }

  if (loading) {
    return (
      <p className="mt-4">
        <Spinner animation="border" size="sm" /> Loading your trips and requests…
      </p>
    )
  }

  const showTrips = (canDrive || !profile) && trips.length > 0
  const showMine = (canRide || !profile) && myRequests.length > 0
  // Accepted offers render only while the request they created is
  // still visible in "Requests I sent" — after the rider cancels
  // that request it leaves the list, and an accepted-offer row
  // pointing down at nothing would just confuse.
  const visibleOffers = offers.filter(
    (o) =>
      o.offer_status === 'pending' ||
      myRequests.some(
        (r) => r.trip_id === o.trip_id && r.request_status === 'accepted',
      ),
  )
  const showOffers = (canRide || !profile) && visibleOffers.length > 0

  // isCurrentRequest: whether one of the rider's requests is still
  // live — pending or accepted on a trip that is still posted or
  // in progress. Covers both flows: a plain request the driver has
  // not answered yet (no offer involved) and a request born from
  // accepting a driver offer.
  const isCurrentRequest = (r: MyRequestRow) =>
    (r.request_status === 'pending' || r.request_status === 'accepted') &&
    (r.trip_status === 'posted' || r.trip_status === 'in_progress')

  // The rider's requests in display order: current ones first (the
  // section the rider acts on — withdraw, pay), then the rest
  // (declined, and accepted requests on finished trips, which stay
  // as the payment record). The database order is kept inside each
  // group.
  const sortedMine = [
    ...myRequests.filter(isCurrentRequest),
    ...myRequests.filter((r) => !isCurrentRequest(r)),
  ]

  if (!error && !showTrips && !showMine && !showOffers) {
    return (
      <>
        {notice && (
          <Alert variant="success" className="mt-4">{notice}</Alert>
        )}
        <Alert variant="info" className="mt-4">
          Nothing to show yet — you have not published any routes, and you
          have no active ride requests.{' '}
          {canDrive && <Link to="/">Publish a route</Link>}
          {canDrive && canRide && ' or '}
          {canRide && <Link to="/">request a ride</Link>}
          {(canDrive || canRide) && ' from Home first.'}
        </Alert>
      </>
    )
  }

  return (
    <>
      {error && (
        <Alert variant="danger" className="mt-4">
          {error}{' '}
          <Button
            size="sm"
            variant="outline-danger"
            onClick={() => {
              setError('')
              setLoading(true)
              setReloadKey((k) => k + 1)
            }}
          >
            Try again
          </Button>
        </Alert>
      )}
      {notice && <Alert variant="success" className="mt-4">{notice}</Alert>}

      {showTrips && (
        <>
          <h2 className="mt-4">Trip requests</h2>
          {trips.map((trip) => {
          const requests = requestsByTrip[trip.trip_id] ?? []
          return (
            <Card key={trip.trip_id} className="mb-3">
              <Card.Header>
                <strong>{trip.origin_address}</strong> → <strong>{trip.destination_address}</strong>{' '}
                <Badge bg={trip.trip_status === 'posted' ? 'success' : 'secondary'}>{trip.trip_status}</Badge>
                <div className="text-muted" style={{ fontSize: '0.9em' }}>
                  Departs {new Date(trip.departure_time).toLocaleString()} · {trip.available_seats} seat(s) open
                </div>
              </Card.Header>
              {requests.length === 0 ? (
                <Card.Body className="text-muted">No requests yet for this trip.</Card.Body>
              ) : (
                <ListGroup variant="flush">
                  {requests.map((r) => (
                    <ListGroup.Item key={r.request_id} className="d-flex justify-content-between align-items-center">
                      <div>
                        <strong>{r.rider_name ?? 'Rider'}</strong>{' '}
                        {r.rider_rating != null
                          ? <span className="text-muted">★ {Number(r.rider_rating).toFixed(1)}</span>
                          : <span className="text-muted">(new rider)</span>}
                        <div style={{ fontSize: '0.9em' }}>
                          {r.seat_requested} seat(s)
                          {r.fare_amount != null && <> · fare ${Number(r.fare_amount).toFixed(2)}</>}
                          {r.pick_up_label && (
                            <> · pickup: {r.pick_up_label}{!r.is_exact && ' (approximate until accepted)'}</>
                          )}
                        </div>
                        <div>
                          <Badge bg={statusVariant(r.request_status)}>{r.request_status}</Badge>{' '}
                          {r.rider_reconfirmed && <Badge bg="info">reconfirmed</Badge>}{' '}
                          {r.rider_at_pickup && <Badge bg="primary">at pickup</Badge>}
                        </div>
                        {r.request_status === 'accepted' && (
                          <TripPaymentCard requestId={r.request_id} viewer="driver" />
                        )}
                      </div>
                      {r.request_status === 'pending' && trip.trip_status === 'posted' && (
                        <div className="d-flex gap-2">
                          <Button
                            size="sm"
                            variant="success"
                            disabled={busyId === r.request_id}
                            onClick={() => respond(trip.trip_id, r.request_id, true)}
                          >
                            {busyId === r.request_id ? 'Working…' : 'Accept'}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline-danger"
                            disabled={busyId === r.request_id}
                            onClick={() => respond(trip.trip_id, r.request_id, false)}
                          >
                            Decline
                          </Button>
                        </div>
                      )}
                    </ListGroup.Item>
                  ))}
                </ListGroup>
              )}
            </Card>
            )
          })}
        </>
      )}

      {showOffers && (
        <>
          <h3 className="mt-4">Offers for you</h3>
          <Card className="mb-3">
            <ListGroup variant="flush">
              {visibleOffers.map((o) => (
                <ListGroup.Item
                  key={o.offer_id}
                  className="d-flex justify-content-between align-items-center"
                >
                  <div>
                    <strong>{o.origin_label ?? o.origin_area ?? 'Origin'}</strong> →{' '}
                    <strong>{o.destination_label ?? o.destination_area ?? 'Destination'}</strong>
                    <div style={{ fontSize: '0.9em' }}>
                      Driver {o.driver_name ?? '—'}
                      {o.driver_rating != null &&
                        <> · ★ {Number(o.driver_rating).toFixed(1)}</>}
                      {o.vehicle_make &&
                        <> · {o.vehicle_make} {o.vehicle_model}</>}
                    </div>
                    <div style={{ fontSize: '0.9em' }}>
                      Departs {new Date(o.departure_time).toLocaleString()} ·{' '}
                      {o.available_seats} seat(s) available
                    </div>
                    <div>
                      <Badge bg={o.offer_status === 'accepted' ? 'success' : 'warning'}>
                        {o.offer_status}
                      </Badge>
                      {o.offer_status === 'accepted' && (
                        <span className="text-muted" style={{ fontSize: '0.9em' }}>
                          {' '}— find it under “Requests I sent” below
                        </span>
                      )}
                    </div>
                  </div>
                  {o.offer_status === 'pending' && (
                    <div className="d-flex gap-2">
                      <Button
                        size="sm"
                        variant="success"
                        disabled={offerBusyId !== null}
                        onClick={() => respondToOffer(o, true)}
                      >
                        {offerBusyId === o.offer_id ? 'Working…' : 'Accept'}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline-secondary"
                        disabled={offerBusyId !== null}
                        onClick={() => respondToOffer(o, false)}
                      >
                        Decline
                      </Button>
                    </div>
                  )}
                </ListGroup.Item>
              ))}
            </ListGroup>
          </Card>
        </>
      )}

      {showMine && (
        <>
          <h3 className="mt-4">Requests I sent</h3>
          {sortedMine.map((r) => (
            <Card key={r.request_id} className="mb-3">
              <Card.Header>
                <strong>{r.origin_label ?? 'Origin'}</strong> →{' '}
                <strong>{r.destination_label ?? 'Destination'}</strong>{' '}
                <Badge bg={r.trip_status === 'posted' ? 'success' : 'secondary'}>
                  {r.trip_status}
                </Badge>
                <div className="text-muted" style={{ fontSize: '0.9em' }}>
                  Departs {new Date(r.departure_time).toLocaleString()} ·{' '}
                  {r.seat_requested} seat(s) requested
                  {r.fare_amount != null &&
                    <> · fare ${Number(r.fare_amount).toFixed(2)}</>}
                </div>
              </Card.Header>
              <ListGroup variant="flush">
                <ListGroup.Item className="d-flex justify-content-between align-items-center">
                  <div>
                    <div style={{ fontSize: '0.9em' }}>
                      Driver {r.driver_name ?? '—'}
                      {r.driver_rating != null &&
                        <> · ★ {Number(r.driver_rating).toFixed(1)}</>}
                      {r.vehicle_make &&
                        <> · {r.vehicle_make} {r.vehicle_model}</>}
                    </div>
                    <div>
                      <Badge bg={statusVariant(r.request_status)}>
                        {r.request_status}
                      </Badge>
                    </div>
                    {r.request_status === 'accepted' && (
                      <TripPaymentCard requestId={r.request_id} viewer="rider" />
                    )}
                  </div>
                  {(r.request_status === 'pending' ||
                    r.request_status === 'accepted') &&
                    r.trip_status === 'posted' && (
                      <Button
                        size="sm"
                        variant="outline-danger"
                        disabled={myBusyId !== null}
                        onClick={() => cancelMine(r)}
                      >
                        {myBusyId === r.request_id ? 'Working…' : 'Cancel request'}
                      </Button>
                    )}
                </ListGroup.Item>
              </ListGroup>
            </Card>
          ))}
        </>
      )}
    </>
  )
}
