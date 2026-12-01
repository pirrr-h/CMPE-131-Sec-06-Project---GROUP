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
//   accepted, exact addresses after), status, fare. Per row:
//     - a pending or accepted request on a still-posted trip gets a
//       Cancel button (cancel_request, with a reason — required for
//       accepted requests; the database applies the refund policy
//       and frees the seat);
//     - an accepted request also mounts its TripPaymentCard.

import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Badge, Button, Card, ListGroup, Spinner } from 'react-bootstrap'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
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

  // loadMyRequests: (re)fetches the signed-in rider's own requests for
  // the "Requests I sent" section. Cancelled requests are filtered out
  // so dead requests do not pile up in the list.
  // Load generation: bumped whenever the effect cleans up (unmount
  // or user change), so a load started for an older session can
  // never write its results — or its error — into the new one.
  const loadGenRef = useRef(0)

  const loadMyRequests = useCallback(async () => {
    const gen = loadGenRef.current
    const { data, error } = await supabase.rpc('list_my_requests')
    if (gen !== loadGenRef.current) return
    if (error) {
      setError(error.message)
      return
    }
    const rows = (data as MyRequestRow[]) ?? []
    setMyRequests(rows.filter((r) => r.request_status !== 'cancelled'))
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
          ? loadMyRequests().catch((err) => {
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
  }, [userId, loadRequests, loadMyRequests, canDrive, canRide, profileKnown, reloadKey])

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

  // cancelMine: the Cancel button on one of the rider's own requests.
  // Asks for a reason first (the database requires one for an accepted
  // request), then calls cancel_request — it frees the seat and queues
  // the refund-policy release job for any held payment, so a paid hold
  // comes back through the drainer at the policy percent. The list is
  // reloaded in the finally block, success or failure, so a row whose
  // status changed since the page loaded (e.g. the driver accepted it,
  // which makes a reason mandatory) refreshes instead of failing the
  // same way on every retry.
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
      else setNotice('Request cancelled. If a card hold was placed, it will be released automatically.')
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

  if (!error && !showTrips && !showMine) {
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

      {showMine && (
        <>
          <h3 className="mt-4">Requests I sent</h3>
          <Card className="mb-3">
            <ListGroup variant="flush">
              {myRequests.map((r) => (
                <ListGroup.Item
                  key={r.request_id}
                  className="d-flex justify-content-between align-items-center"
                >
                  <div>
                    <strong>{r.origin_label ?? 'Origin'}</strong> →{' '}
                    <strong>{r.destination_label ?? 'Destination'}</strong>
                    <div style={{ fontSize: '0.9em' }}>
                      Driver {r.driver_name ?? '—'}
                      {r.driver_rating != null &&
                        <> · ★ {Number(r.driver_rating).toFixed(1)}</>}
                      {r.vehicle_make &&
                        <> · {r.vehicle_make} {r.vehicle_model}</>}
                    </div>
                    <div style={{ fontSize: '0.9em' }}>
                      Departs {new Date(r.departure_time).toLocaleString()} ·{' '}
                      {r.seat_requested} seat(s)
                      {r.fare_amount != null &&
                        <> · fare ${Number(r.fare_amount).toFixed(2)}</>}
                    </div>
                    <div>
                      <Badge bg={statusVariant(r.request_status)}>
                        {r.request_status}
                      </Badge>
                      {(r.request_status === 'pending' ||
                        r.request_status === 'accepted') && (
                        <>
                          {' '}
                          <Badge bg={r.trip_status === 'posted' ? 'success' : 'secondary'}>
                            trip: {r.trip_status}
                          </Badge>
                        </>
                      )}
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
              ))}
            </ListGroup>
          </Card>
        </>
      )}
    </>
  )
}
