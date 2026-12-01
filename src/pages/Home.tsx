import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Alert, Badge, Button, Card, Col, Form, ListGroup, Row, Spinner } from 'react-bootstrap'
import { Link, useNavigate } from 'react-router-dom'
import HomeMap, { type HomeMapMarker, type RoutePreview } from '../components/HomeMap'
import type { Profile } from '../lib/useProfile'
import { supabase } from '../lib/supabase'
import { driverPayoutBlocker, riderPaymentBlocker } from '../lib/paymentSetup'
import { geocode, getRoute } from '../lib/geocode'
import type { Place } from '../lib/geocode'
import LiveUpdates from '../components/LiveUpdates'
import TripPaymentCard from '../components/TripPaymentCard'

// Home — the single main page. Rider mode carries the ride-request
// form (the old Let's Go page) above the matching drivers; driver
// mode carries the publish form and published-routes list (the
// old Publish Route page) above the matching riders. The two old
// pages are gone; their code lives here as the RideRequestForm
// and PublishTripSection sections, behavior unchanged.
interface HomeProps {
  userId: string
  profile: Profile | null
}

interface RiderRoute {
  route_id: string
  rider_id: string
  departure_time: string
  seats_needed: number
  search_radius_miles: number
  origin_address: string
  origin_latitude: number
  origin_longitude: number
  destination_address: string
  destination_latitude: number
  destination_longitude: number
}

interface DriverMatch {
  trip_id: string
  driver_id: string
  driver_name: string | null
  driver_rating: number | null
  vehicle_make: string
  vehicle_model: string
  departure_time: string
  available_seats: number
  approx_origin_lat: number
  approx_origin_lng: number
  origin_distance_miles: number
  dest_distance_miles: number
  minutes_apart: number
  match_score: number
}

interface RiderMatch {
  route_id: string
  rider_id: string
  rider_name: string | null
  rider_rating: number | null
  departure_time: string
  seats_needed: number
  approx_origin_lat: number
  approx_origin_lng: number
  origin_distance_miles: number
  dest_distance_miles: number
  minutes_apart: number
  match_score: number
  // The driver's trip this rider matched (attached by the loader —
  // the matching function answers per trip, and a match always
  // belongs to one specific trip).
  trip_id: string
  trip_origin_address: string
  trip_destination_address: string
}

interface PublishedTrip {
  trip_id: string
  departure_time: string
  available_seats: number
  origin_address: string
  destination_address: string
}

// One of the signed-in driver's own ride offers, for the "Offers
// you sent" list: every status, with the rider's display name
// resolved from public_profiles.
interface SentOffer {
  offer_id: string
  trip_id: string
  route_id: string
  rider_id: string
  offer_status: string
  created_at: string
  rider_name: string | null
}

type Mode = 'rider' | 'driver'

export default function Home({ userId, profile }: HomeProps) {
  const navigate = useNavigate()

  const canRide =
    profile?.role === 'rider' ||
    profile?.role === 'both' ||
    profile?.role === 'admin'

  const canDrive =
    profile?.role === 'driver' ||
    profile?.role === 'both' ||
    profile?.role === 'admin'

  const defaultMode: Mode | null =
    profile?.role === 'rider' ? 'rider' :
    profile?.role === 'driver' ? 'driver' :
    null

  const [mode, setMode] = useState<Mode | null>(defaultMode)
  const [route, setRoute] = useState<RiderRoute | null>(null)
  const [driverMatches, setDriverMatches] = useState<DriverMatch[]>([])
  const [riderMatches, setRiderMatches] = useState<RiderMatch[]>([])
  const [requestedTripIds, setRequestedTripIds] = useState<string[]>([])
  // This rider's open (pending/accepted) request per trip, keyed by
  // trip id — the match card's Cancel request button needs the
  // request id and its status (a reason is mandatory for accepted).
  const [openRequestByTrip, setOpenRequestByTrip] = useState<
    Record<string, { request_id: string; request_status: string }>
  >({})
  // The trip whose request cancellation is currently running, so
  // its Cancel button shows the busy label and cannot double-fire.
  const [cancellingTripId, setCancellingTripId] = useState<string | null>(null)
  // Synchronous guard for cancellations in flight, keyed by trip
  // id: the busy state above only takes effect after a re-render,
  // so without this a rapid double-click could open two prompts
  // before the button disables.
  const cancellingRef = useRef<Set<string>>(new Set())
  // This rider's finished requests per trip (cancelled/declined),
  // keyed by trip id with the end status as the value. The database
  // allows only one request row per rider per trip ever, so a
  // finished request still blocks a new one — the card shows its
  // end state ("Request cancelled") instead of offering Request
  // ride again.
  const [closedRequestByTrip, setClosedRequestByTrip] = useState<Record<string, string>>({})
  // The trip whose ride request is currently being sent (payment
  // check + insert), so its button disables for the whole call —
  // the payment check is a network round trip, and without this a
  // second click during it could send the request twice.
  const [requestingId, setRequestingId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [acceptedTripId, setAcceptedTripId] = useState<string | null>(null)

  // The route preview the single Home map is showing (asked for by
  // one of the forms), or null for the match markers. requestId
  // makes every Preview click a fresh request.
  const [preview, setPreview] = useState<RoutePreview | null>(null)
  const previewSeq = useRef(0)

  // The signed-in driver's own ride offers, keyed by
  // "trip_id:route_id" — loaded from ride_offers (drivers may read
  // their own offers) so a match card can show Offer ride / Offer
  // sent / Withdraw for the right pair.
  const [offersByKey, setOffersByKey] = useState<
    Record<string, { offer_id: string; offer_status: string }>
  >({})
  // Every offer the driver has sent, newest first, for the "Offers
  // you sent" list. The list matters because the matching function
  // stops returning a rider's card as soon as any offer exists for
  // the pair — without it, a pending offer's Withdraw button would
  // have nowhere to live after the next reload.
  const [sentOffers, setSentOffers] = useState<SentOffer[]>([])
  // Generation counter for offer loads, so a slow earlier load
  // cannot overwrite a newer one.
  const offersSeq = useRef(0)
  // The "trip_id:route_id" whose offer/withdraw call is in flight.
  const [offeringKey, setOfferingKey] = useState<string | null>(null)

  // The rider's accepted request on that trip, which is what the
  // payment card acts on (a hold is placed per request, not per trip).
  const [acceptedRequestId, setAcceptedRequestId] = useState<string | null>(null)

  // Clears the accepted trip and its request the moment the mode
  // leaves 'rider', adjusted during render — React's pattern for
  // state that tracks a changed value — instead of synchronously
  // inside the effect below.
  const [modeForAcceptedTrip, setModeForAcceptedTrip] = useState(mode)
  if (mode !== modeForAcceptedTrip) {
    setModeForAcceptedTrip(mode)
    if (mode !== 'rider') {
      setAcceptedTripId(null)
      setAcceptedRequestId(null)
    }
  }

  // useState reads defaultMode only once, so if the profile arrived
  // after the first render, adopt the role's default mode now —
  // adjusted during render, the same pattern as above. Without this,
  // a late profile would leave a single-role user with no mode and
  // no form (and the old /lets-go and /publish pages that used to be
  // a way around it are gone).
  if (mode === null && defaultMode !== null) {
    setMode(defaultMode)
  }

  // If the account's role changed mid-session, a mode it can no
  // longer use reconciles to the mode it can use — same render-time
  // adjustment pattern. (Both-role and admin accounts keep either.)
  if (mode === 'rider' && !canRide && canDrive) {
    setMode('driver')
  }
  if (mode === 'driver' && !canDrive && canRide) {
    setMode('rider')
  }

  // One load generation counter shared by both match loaders: when
  // any load starts (a mode switch, a form save), every older
  // in-flight load is stale — its results must not overwrite the
  // newer load's state or clear its loading flag. Shared, not
  // per-loader, so switching modes invalidates the other mode's
  // in-flight load too.
  const loadSeq = useRef(0)

  const loadRiderMatches = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    setError('')
    setSuccess('')

    try {
    const { data: routeData, error: routeError } = await supabase
      .from('rider_routes')
      .select(
        'route_id, rider_id, departure_time, seats_needed, search_radius_miles, ' +
          'origin_address, origin_latitude, origin_longitude, ' +
          'destination_address, destination_latitude, destination_longitude',
      )
      .eq('rider_id', userId)
      .eq('route_status', 'open')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (seq !== loadSeq.current) return

    if (routeError) {
      setError(routeError.message)
      setLoading(false)
      return
    }

    if (!routeData) {
      setRoute(null)
      setDriverMatches([])
      setLoading(false)
      return
    }

    const currentRoute = routeData as unknown as RiderRoute
    setRoute(currentRoute)

    // Seed the already-requested set from the database, so a trip
    // this rider requested in an earlier visit shows its real state
    // instead of a live Request button: an open request shows
    // "Request sent" (with its Cancel button), and a finished one
    // shows its end state — the database allows only one request
    // row per rider per trip ever, so a cancelled or declined
    // request still blocks a new one (the insert would only bounce
    // off the duplicate-request rule).
    const { data: existing, error: existingError } = await supabase
      .from('trip_requests')
      .select('trip_id, request_id, request_status')
      .eq('rider_id', userId)
    if (seq !== loadSeq.current) return
    if (existingError) {
      // A failed read must not be treated as "no requests": the
      // state maps keep whatever they already hold instead of
      // being overwritten with empty state.
      setError(`Could not load your existing requests: ${existingError.message}`)
      setLoading(false)
      return
    }
    const existingRows = (existing as { trip_id: string; request_id: string; request_status: string }[]) ?? []
    setRequestedTripIds(existingRows.map((r) => r.trip_id))
    setOpenRequestByTrip(
      Object.fromEntries(
        existingRows
          .filter((r) => r.request_status === 'pending' || r.request_status === 'accepted')
          .map((r) => [r.trip_id, { request_id: r.request_id, request_status: r.request_status }]),
      ),
    )
    setClosedRequestByTrip(
      Object.fromEntries(
        existingRows
          .filter((r) => r.request_status !== 'pending' && r.request_status !== 'accepted')
          .map((r) => [r.trip_id, r.request_status]),
      ),
    )

    const { data, error: matchError } = await supabase.rpc(
      'find_drivers_for_route',
      {
        p_origin_lat: currentRoute.origin_latitude,
        p_origin_lng: currentRoute.origin_longitude,
        p_dest_lat: currentRoute.destination_latitude,
        p_dest_lng: currentRoute.destination_longitude,
        p_departure: currentRoute.departure_time,
        p_seats: currentRoute.seats_needed,
        p_radius_miles: Number(currentRoute.search_radius_miles),
        p_window_minutes: 60,
        p_limit: 10,
      },
    )

    if (seq !== loadSeq.current) return

    if (matchError) setError(matchError.message)
    else setDriverMatches((data as DriverMatch[]) ?? [])
    } catch (err) {
      if (seq === loadSeq.current) {
        setError(err instanceof Error ? err.message : 'Could not load matches.')
      }
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [userId])

  const loadRiderMatchesForDriver = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    setError('')
    setSuccess('')

    try {
    const { data: trips, error: tripError } = await supabase
      .from('trips')
      .select(
        'trip_id, departure_time, available_seats, origin_address, destination_address',
      )
      .eq('creator_id', userId)
      .eq('trip_status', 'posted')
      .order('departure_time', { ascending: true })

    if (seq !== loadSeq.current) return

    if (tripError) {
      setError(tripError.message)
      setLoading(false)
      return
    }

    const matches: RiderMatch[] = []

    for (const trip of (trips as PublishedTrip[]) ?? []) {
      if (seq !== loadSeq.current) return
      const { data, error: matchError } = await supabase.rpc(
        'find_riders_for_trip',
        {
          p_trip_id: trip.trip_id,
          p_radius_miles: 5,
          p_window_minutes: 60,
          p_limit: 10,
        },
      )

      if (matchError) {
        setError(matchError.message)
        continue
      }

      for (const rider of (data as RiderMatch[]) ?? []) {
        matches.push({
          ...rider,
          trip_id: trip.trip_id,
          trip_origin_address: trip.origin_address,
          trip_destination_address: trip.destination_address,
        })
      }
    }

    if (seq !== loadSeq.current) return

    setRiderMatches(matches)
    } catch (err) {
      if (seq === loadSeq.current) {
        setError(err instanceof Error ? err.message : 'Could not load matches.')
      }
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [userId])

  // Loads the signed-in driver's own offers in every status.
  // Pending and accepted offers also go into the keyed map the
  // match cards read; the full list feeds the "Offers you sent"
  // section, which is where an offer stays reachable after the
  // rider's match card stops being returned. Drivers may read their
  // own ride_offers rows directly; there is no driver-side list
  // function. Rider names come from public_profiles; if that lookup
  // fails the list still loads, with names blank.
  const loadMyOffers = useCallback(async () => {
    const seq = ++offersSeq.current

    try {
      const { data, error: offersError } = await supabase
        .from('ride_offers')
        .select('offer_id, trip_id, route_id, rider_id, offer_status, created_at')
        .eq('driver_id', userId)
        .order('created_at', { ascending: false })

      if (seq !== offersSeq.current) return

      if (offersError) {
        setError(offersError.message)
        return
      }

      const rows = (data ?? []) as Omit<SentOffer, 'rider_name'>[]

      const riderIds = [...new Set(rows.map((row) => row.rider_id))]
      const names = new Map<string, string | null>()
      if (riderIds.length > 0) {
        const { data: profiles } = await supabase
          .from('public_profiles')
          .select('user_id, full_name')
          .in('user_id', riderIds)
        for (const profile of (profiles ?? []) as {
          user_id: string
          full_name: string | null
        }[]) {
          names.set(profile.user_id, profile.full_name)
        }
      }

      if (seq !== offersSeq.current) return

      const byKey: Record<string, { offer_id: string; offer_status: string }> = {}
      for (const row of rows) {
        if (row.offer_status === 'pending' || row.offer_status === 'accepted') {
          byKey[`${row.trip_id}:${row.route_id}`] = {
            offer_id: row.offer_id,
            offer_status: row.offer_status,
          }
        }
      }
      setOffersByKey(byKey)
      setSentOffers(
        rows.map((row) => ({
          ...row,
          rider_name: names.get(row.rider_id) ?? null,
        })),
      )
    } catch (err) {
      if (seq === offersSeq.current) {
        setError(err instanceof Error ? err.message : 'Could not load your offers.')
      }
    }
  }, [userId])

  // Loads the matches for the chosen mode whenever the mode changes.
  // The loaders reset the loading and message state before fetching,
  // which the set-state-in-effect rule flags; that reset is intentional,
  // so the rule is disabled for the loader call inside this effect.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (mode === 'rider') void loadRiderMatches()
    if (mode === 'driver') {
      void loadRiderMatchesForDriver()
      void loadMyOffers()
    }
  }, [mode, loadRiderMatches, loadRiderMatchesForDriver, loadMyOffers])

  // Leaving Home invalidates any in-flight match or offer load, so
  // it cannot write state after unmount.
  useEffect(() => {
    return () => {
      loadSeq.current += 1
      offersSeq.current += 1
    }
  }, [])

  useEffect(() => {
  if (mode !== 'rider') return

  let cancelled = false
  let acceptSeq = 0

  async function loadAcceptedTrip() {
    const mySeq = ++acceptSeq
    // Only trips that are still upcoming or underway count — once
    // a trip completes, its live map and payment card leave Home
    // (Kyaw's decision, 2026-11-30). The join reads the trip's
    // status through the accepted request; riders may read trips
    // they are accepted on, so the join is allowed.
    const { data, error: acceptedError } = await supabase
      .from('trip_requests')
      .select('request_id, trip_id, request_status, trips!inner(trip_status)')
      .eq('rider_id', userId)
      .eq('request_status', 'accepted')
      .in('trips.trip_status', ['posted', 'in_progress'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    // A burst of realtime events starts several of these; only the
    // latest invocation may write the accepted-trip state.
    if (cancelled || mySeq !== acceptSeq) return

    if (acceptedError) {
      setError(acceptedError.message)
      return
    }

    setAcceptedTripId(data?.trip_id ?? null)
    setAcceptedRequestId(data?.request_id ?? null)
  }

  void loadAcceptedTrip()

  const channel = supabase
    .channel(`accepted-trip-${userId}`)
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'trip_requests',
        filter: `rider_id=eq.${userId}`,
      },
      () => {
        // Any change to one of the rider's own requests re-reads the
        // latest accepted one — so a request that leaves 'accepted'
        // (cancelled, declined) clears the payment card and live map
        // instead of leaving them showing a dead trip.
        void loadAcceptedTrip()
      },
    )
    .subscribe()

    return () => {
      cancelled = true
      supabase.removeChannel(channel)
    }
  }, [userId, mode])


useEffect(() => {
  if (mode !== 'driver') return

  let cancelled = false
  let driverAcceptSeq = 0

  async function loadDriverAcceptedTrip() {
    const mySeq = ++driverAcceptSeq
    const { data: trips, error: tripsError } = await supabase
      .from('trips')
      .select('trip_id')
      .eq('creator_id', userId)
      .in('trip_status', ['posted', 'in_progress'])

    // Realtime bursts start several of these N+1 loops; only the
    // latest invocation may write the accepted-trip state.
    if (cancelled || mySeq !== driverAcceptSeq) return

    if (tripsError) {
      setError(tripsError.message)
      return
    }

    for (const trip of trips ?? []) {
      const { data: requests, error: requestsError } =
        await supabase.rpc('list_trip_requests', {
          p_trip_id: trip.trip_id,
        })

      if (cancelled || mySeq !== driverAcceptSeq) return

      if (requestsError) {
        setError(requestsError.message)
        return
      }

      const acceptedRider = (requests ?? []).some(
        (request: { request_status: string }) =>
          request.request_status === 'accepted',
      )

      if (acceptedRider) {
        setAcceptedTripId(trip.trip_id)
        return
      }
    }

    setAcceptedTripId(null)
  }

  void loadDriverAcceptedTrip()

  const channel = supabase
    .channel(`driver-accepted-trip-${userId}`)
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'trip_requests',
      },
      () => {
        void loadDriverAcceptedTrip()
      },
    )
    .subscribe()

  return () => {
    cancelled = true
    supabase.removeChannel(channel)
  }
  }, [userId, mode])



  // refreshRequestState: re-reads this rider's one request row for
  // a trip (the rider/trip pair is unique, so at most one row ever
  // exists) and syncs the match-card state maps to what the
  // database actually holds. Used when an action fails because the
  // request changed outside this page — the driver accepted or
  // declined it, or it was cancelled on the Requests page. Returns
  // the row itself, null when no row exists, or undefined when
  // the re-read itself failed (state then stays as it was).
  async function refreshRequestState(
    tripId: string,
  ): Promise<{ request_id: string; request_status: string } | null | undefined> {
    const { data, error: refreshError } = await supabase
      .from('trip_requests')
      .select('request_id, request_status')
      .eq('trip_id', tripId)
      .eq('rider_id', userId)
      .maybeSingle()
    if (refreshError) return undefined
    if (!data) {
      setOpenRequestByTrip((current) => {
        const next = { ...current }
        delete next[tripId]
        return next
      })
      setClosedRequestByTrip((current) => {
        const next = { ...current }
        delete next[tripId]
        return next
      })
      setRequestedTripIds((current) => current.filter((id) => id !== tripId))
      return null
    }
    const row = data as { request_id: string; request_status: string }
    if (row.request_status === 'pending' || row.request_status === 'accepted') {
      setOpenRequestByTrip((current) => ({
        ...current,
        [tripId]: { request_id: row.request_id, request_status: row.request_status },
      }))
      setClosedRequestByTrip((current) => {
        const next = { ...current }
        delete next[tripId]
        return next
      })
    } else {
      setClosedRequestByTrip((current) => ({ ...current, [tripId]: row.request_status }))
      setOpenRequestByTrip((current) => {
        const next = { ...current }
        delete next[tripId]
        return next
      })
    }
    setRequestedTripIds((current) => (current.includes(tripId) ? current : [...current, tripId]))
    return row
  }

  async function requestRide(match: DriverMatch) {
    if (!route) return

    setError('')
    setSuccess('')
    setRequestingId(match.trip_id)

    try {
      const paymentBlocker = await riderPaymentBlocker()
      if (paymentBlocker) {
        setError(paymentBlocker)
        return
      }

      const { data: inserted, error: requestError } = await supabase
        .from('trip_requests')
        .insert({
          trip_id: match.trip_id,
          rider_id: userId,
          seat_requested: route.seats_needed,
          pick_up_address: route.origin_address,
          pick_up_latitude: route.origin_latitude,
          pick_up_longitude: route.origin_longitude,
          request_status: 'pending',
        })
        .select('request_id')

      if (requestError) {
        // The database allows only one open request per rider per
        // trip (a unique index), so a repeat click that slips past
        // the disabled button — or a fresh page where this visit has
        // forgotten the earlier request — lands here. Show it as
        // what it is instead of the raw constraint error.
        if ((requestError as { code?: string }).code === '23505') {
          // One request row per rider per trip, ever — mirror what
          // the database actually holds for the pair and word the
          // message for that state: an open request is a duplicate
          // click; a finished one means this trip cannot be
          // requested again.
          const row = await refreshRequestState(match.trip_id)
          if (row === undefined) {
            setError('Could not check your existing request for this trip.')
          } else if (row === null) {
            // No request row exists for this pair, so the
            // violation came from something else — show the
            // database's own message instead of a wrong claim.
            setError(requestError.message)
          } else if (row.request_status === 'pending' || row.request_status === 'accepted') {
            setError('You already have an open request for this trip.')
          } else {
            setError('You already requested this trip — each trip can be requested only once.')
          }
          return
        }
        setError(requestError.message)
        return
      }

      setRequestedTripIds((current) => (current.includes(match.trip_id) ? current : [...current, match.trip_id]))
      const insertedRow = (inserted as { request_id: string }[] | null)?.[0]
      if (insertedRow) {
        setOpenRequestByTrip((current) => ({
          ...current,
          [match.trip_id]: { request_id: insertedRow.request_id, request_status: 'pending' },
        }))
      } else {
        // The insert landed but returned no row to take the id
        // from — re-read it so the Cancel button still appears.
        const row = await refreshRequestState(match.trip_id)
        if (row === undefined || row === null) {
          setError('Your request was submitted, but its current status could not be loaded. Refresh the page to manage it.')
          return
        }
      }
      setSuccess('Ride request sent to the driver.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send the ride request.')
    } finally {
      setRequestingId(null)
    }
  }

  // cancelRideRequest: the Cancel request button on a driver match
  // card for a trip this rider already requested. Mirrors the
  // Requests page: a reason is prompted (mandatory for an accepted
  // request, capped at 200 characters), then cancel_request frees
  // the seat and queues the refund-policy release for any held
  // payment. On success the card shows "Request cancelled" — the
  // cancelled row still occupies the rider/trip pair, so the trip
  // cannot be requested again. Match cards only list posted
  // trips, so the posted-only cancel rule holds here just as it
  // does on the Requests page.
  async function cancelRideRequest(match: DriverMatch) {
    const open = openRequestByTrip[match.trip_id]
    if (!open) return
    // Synchronous double-click guard: the busy state only disables
    // the button after a re-render, and this handler awaits (a
    // re-read, then the prompt) before reaching it — the ref is
    // set before the first await and released in the finally.
    if (cancellingRef.current.has(match.trip_id)) return
    cancellingRef.current.add(match.trip_id)

    try {
      // Re-read the request before prompting: it may have changed
      // since the page loaded (the driver accepted or declined
      // it, or it was cancelled elsewhere). The cancellation uses
      // the fresh row's id and status, not the cached ones. A
      // failed re-read falls back to the cached row — and then a
      // reason is required anyway, since the current status is
      // unverified (a now-accepted request would reject a
      // reason-less cancel and force a retry).
      const freshRow = await refreshRequestState(match.trip_id)
      if (
        freshRow === null ||
        (freshRow !== undefined && freshRow.request_status !== 'pending' && freshRow.request_status !== 'accepted')
      ) {
        setError('That request is no longer open.')
        return
      }
      const requestId = freshRow === undefined ? open.request_id : freshRow.request_id
      const currentStatus = freshRow === undefined ? open.request_status : freshRow.request_status

      const reason = window.prompt('Reason for cancelling this request (the driver will see it):', '')
      if (reason === null) return
      if (reason.trim() === '') {
        if (currentStatus === 'accepted') {
          setError('A reason is required to cancel an accepted request.')
          return
        }
        if (freshRow === undefined) {
          setError("Please add a reason — the request's current status could not be verified.")
          return
        }
      }
      if (reason.trim().length > 200) {
        setError('Please keep the reason under 200 characters.')
        return
      }

      setError('')
      setSuccess('')
      setCancellingTripId(match.trip_id)
      try {
        const { error: cancelError } = await supabase.rpc('cancel_request', {
          p_request_id: requestId,
          p_reason: reason.trim() === '' ? null : reason.trim(),
        })
        if (cancelError) {
          // The request may have changed outside this page (the
          // driver accepted or declined it, or it was cancelled
          // elsewhere) — resync the card to the database state so
          // a stale Cancel button does not keep failing the same
          // way. If the resync itself fails, say so instead of
          // leaving the stale button looking authoritative.
          const row = await refreshRequestState(match.trip_id)
          setError(
            row === undefined
              ? `${cancelError.message} Refresh the page to see the request's current state.`
              : cancelError.message,
          )
          return
        }
        // The cancelled row still occupies the rider/trip pair,
        // so the trip stays in the requested set and the card
        // shows the end state ("Request cancelled") instead of
        // offering Request ride again — a new insert would only
        // be rejected.
        setOpenRequestByTrip((current) => {
          const next = { ...current }
          delete next[match.trip_id]
          return next
        })
        setClosedRequestByTrip((current) => ({ ...current, [match.trip_id]: 'cancelled' }))
        setRequestedTripIds((current) => (current.includes(match.trip_id) ? current : [...current, match.trip_id]))
        setSuccess('Request cancelled. If a card hold was placed, it will be released automatically.')
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not cancel the request.')
      } finally {
        setCancellingTripId(null)
      }
    } finally {
      cancellingRef.current.delete(match.trip_id)
    }
  }

  // Sends a ride offer for one matched rider route through the
  // database's offer_ride (it checks the trip is the driver's, the
  // route is open, the seats fit and the preferences match, and it
  // refuses a duplicate), then reloads the driver's offers.
  async function offerRide(match: RiderMatch) {
    const key = `${match.trip_id}:${match.route_id}`
    setError('')
    setSuccess('')
    setOfferingKey(key)

    try {
      const { error: offerError } = await supabase.rpc('offer_ride', {
        p_trip_id: match.trip_id,
        p_route_id: match.route_id,
      })

      if (offerError) {
        setError(offerError.message)
        return
      }

      setSuccess(`Offer sent to ${match.rider_name ?? 'the rider'}.`)
      await loadMyOffers()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send the offer.')
    } finally {
      setOfferingKey(null)
    }
  }

  // Withdraws one of the driver's pending offers through
  // withdraw_offer, then reloads the driver's offers.
  async function withdrawOffer(match: RiderMatch) {
    const key = `${match.trip_id}:${match.route_id}`
    const offer = offersByKey[key]
    if (!offer) return

    setError('')
    setSuccess('')
    setOfferingKey(key)

    try {
      const { error: withdrawError } = await supabase.rpc('withdraw_offer', {
        p_offer_id: offer.offer_id,
      })

      if (withdrawError) {
        setError(withdrawError.message)
        return
      }

      setSuccess('Offer withdrawn.')
      await loadMyOffers()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not withdraw the offer.')
    } finally {
      setOfferingKey(null)
    }
  }

  // Withdraws a pending offer from the "Offers you sent" list —
  // the same withdraw_offer call as the match card's button, for
  // offers whose match card is no longer being returned.
  async function withdrawSentOffer(offer: SentOffer) {
    const key = `${offer.trip_id}:${offer.route_id}`
    setError('')
    setSuccess('')
    setOfferingKey(key)

    try {
      const { error: withdrawError } = await supabase.rpc('withdraw_offer', {
        p_offer_id: offer.offer_id,
      })

      if (withdrawError) {
        setError(withdrawError.message)
        return
      }

      setSuccess('Offer withdrawn.')
      await loadMyOffers()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not withdraw the offer.')
    } finally {
      setOfferingKey(null)
    }
  }

  // Asks the single Home map to preview the route between two
  // addresses (a form's Preview route button) and scrolls the map
  // into view.
  function showPreview(origin: string, destination: string) {
    setPreview({
      origin,
      destination,
      requestId: ++previewSeq.current,
    })
    document
      .getElementById('home-map')
      ?.scrollIntoView({ behavior: 'smooth' })
  }

  // Switches the page mode and drops any route preview, which
  // belonged to the other mode's form.
  function switchMode(next: Mode) {
    setPreview(null)
    setMode(next)
  }

  // The map markers for the current matches, memoized on the match
  // lists: HomeMap redraws its markers (and re-fits the camera)
  // whenever the array identity changes, so rebuilding these on
  // every render would make unrelated state changes — an offer
  // being sent, a success message — yank the map around.
  const driverMarkers: HomeMapMarker[] = useMemo(
    () =>
      driverMatches.map((match) => ({
        id: match.trip_id,
        longitude: Number(match.approx_origin_lng),
        latitude: Number(match.approx_origin_lat),
        title: match.driver_name ?? 'Available driver',
        details: `${match.vehicle_make} ${match.vehicle_model} · ${match.origin_distance_miles} miles away`,
        color: '#2563eb',
      })),
    [driverMatches],
  )

  // The rider-side counterpart of driverMarkers, memoized for the
  // same reason.
  const riderMarkers: HomeMapMarker[] = useMemo(
    () =>
      riderMatches.map((match) => ({
        id: `${match.trip_id}:${match.route_id}`,
        longitude: Number(match.approx_origin_lng),
        latitude: Number(match.approx_origin_lat),
        title: match.rider_name ?? 'Potential rider',
        details: `${match.seats_needed} seat(s) · ${match.origin_distance_miles} miles away`,
        color: '#16a34a',
      })),
    [riderMatches],
  )

  // Handles a click on a map marker: in driver mode it goes to the
  // Requests page (the rider's card lives in the match list, which
  // the map does not scroll to); in rider mode it scrolls the
  // driver's card into view. Stable across renders for the same
  // reason the marker arrays are memoized.
  const handleMarkerClick = useCallback(
    (marker: HomeMapMarker) => {
      if (mode === 'driver') {
        navigate('/requests')
      } else {
        document
          .getElementById(`driver-${marker.id}`)
          ?.scrollIntoView({ behavior: 'smooth' })
      }
    },
    [mode, navigate],
  )

  if (!profile) {
    return (
      <Alert variant="danger" className="mt-4">
        Couldn&apos;t load your profile. Refresh the page to try again.
      </Alert>
    )
  }

  if (!mode && canRide && canDrive) {
    return (
      <>
        <h1 className="mt-4">Welcome to Poolr</h1>
        <p>What are you looking for today?</p>

        <Row className="g-4 mt-2">
          <Col md={6}>
            <Card className="text-center">
              <Card.Body>
                <Card.Title>Rider</Card.Title>
                <Card.Text>Find a driver for your trip.</Card.Text>
                <Button size="lg" onClick={() => switchMode('rider')}>
                  Find a ride
                </Button>
              </Card.Body>
            </Card>
          </Col>

          <Col md={6}>
            <Card className="text-center">
              <Card.Body>
                <Card.Title>Driver</Card.Title>
                <Card.Text>Find riders near your route.</Card.Text>
                <Button size="lg" variant="success" onClick={() => switchMode('driver')}>
                  Find riders
                </Button>
              </Card.Body>
            </Card>
          </Col>
        </Row>
      </>
    )
  }

  return (
    <>
      <div className="d-flex justify-content-between align-items-center mt-4">
        <div>
          <h2>{mode === 'rider' ? 'Find a ride' : 'Find riders'}</h2>
          <p className="text-muted mb-0">
            {mode === 'rider'
              ? 'Browse drivers that match your route.'
              : 'Browse riders that match your published routes.'}
          </p>
        </div>

        {canRide && canDrive && (
          <Button
            variant="outline-secondary"
            onClick={() => switchMode(mode === 'rider' ? 'driver' : 'rider')}
          >
            Switch to {mode === 'rider' ? 'Driver' : 'Rider'}
          </Button>
        )}
      </div>

      {error && <Alert variant="danger" className="mt-3">{error}</Alert>}
      {success && <Alert variant="success" className="mt-3">{success}</Alert>}

      <div id="home-map" className="mt-4">
        <HomeMap
          markers={mode === 'rider' ? driverMarkers : riderMarkers}
          emptyMessage={
            loading
              ? 'Finding matches…'
              : mode === 'rider'
                ? 'No matching drivers found yet.'
                : 'No matching riders found yet.'
          }
          onMarkerClick={handleMarkerClick}
          preview={preview}
          onClosePreview={() => setPreview(null)}
          userId={userId}
          liveTripId={acceptedTripId}
        />
      </div>

      {acceptedTripId && (
        <>
          {mode === 'rider' && acceptedRequestId && (
            <TripPaymentCard requestId={acceptedRequestId} viewer="rider" />
          )}

          <LiveUpdates
            userId={userId}
            tripId={acceptedTripId}
          />
        </>
      )}
      


      {canRide && mode === 'rider' && (
        <RideRequestForm userId={userId} onSaved={() => void loadRiderMatches()} onPreviewRoute={showPreview} />
      )}

      {canDrive && mode === 'driver' && (
        <PublishTripSection userId={userId} onPublished={() => void loadRiderMatchesForDriver()} onPreviewRoute={showPreview} />
      )}

      {loading ? (
        <p className="mt-4">
          <Spinner animation="border" size="sm" /> Finding matches…
        </p>
      ) : mode === 'rider' && !route ? (
        <Alert variant="info" className="mt-4">
          Save your ride request above to see matching drivers.
        </Alert>
      ) : (
        <>
          <Row className="g-3 mt-2">
            {mode === 'rider'
              ? driverMatches.map((match) => (
                  <Col md={6} key={match.trip_id}>
                    <Card id={`driver-${match.trip_id}`}>
                      <Card.Body>
                        <Card.Title>
                          {match.driver_name ?? 'Driver'}
                        </Card.Title>
                        <Card.Text>
                          {match.vehicle_make} {match.vehicle_model}
                          <br />
                          Departure:{' '}
                          {new Date(match.departure_time).toLocaleString()}
                          <br />
                          {match.origin_distance_miles} miles from pickup
                          <br />
                          Match score: {match.match_score}
                        </Card.Text>

                        <Button
                          disabled={requestedTripIds.includes(match.trip_id) || requestingId !== null}
                          onClick={() => requestRide(match)}
                        >
                          {openRequestByTrip[match.trip_id]
                            ? openRequestByTrip[match.trip_id].request_status === 'accepted'
                              ? 'Request accepted'
                              : 'Request sent'
                            : closedRequestByTrip[match.trip_id]
                              ? `Request ${closedRequestByTrip[match.trip_id]}`
                              : requestedTripIds.includes(match.trip_id)
                                ? 'Request sent'
                                : 'Request ride'}
                        </Button>
                        {openRequestByTrip[match.trip_id] && (
                          <Button
                            variant="outline-danger"
                            className="ms-2"
                            disabled={cancellingTripId !== null || requestingId !== null}
                            onClick={() => cancelRideRequest(match)}
                          >
                            {cancellingTripId === match.trip_id ? 'Working…' : 'Cancel request'}
                          </Button>
                        )}
                      </Card.Body>
                    </Card>
                  </Col>
                ))
              : riderMatches.map((match) => (
                  <Col md={6} key={`${match.trip_id}:${match.route_id}`}>
                    <Card>
                      <Card.Body>
                        <Card.Title>
                          {match.rider_name ?? 'Rider'}
                        </Card.Title>
                        <Card.Text>
                          {match.seats_needed} seat(s)
                          <br />
                          Departure:{' '}
                          {new Date(match.departure_time).toLocaleString()}
                          <br />
                          {match.origin_distance_miles} miles from your route
                          <br />
                          Match score: {match.match_score}
                          <br />
                          Your trip: {match.trip_origin_address} →{' '}
                          {match.trip_destination_address}
                        </Card.Text>

                        {(() => {
                          const key = `${match.trip_id}:${match.route_id}`
                          const offer = offersByKey[key]

                          if (offer?.offer_status === 'accepted') {
                            return <Badge bg="success">Offer accepted</Badge>
                          }

                          if (offer?.offer_status === 'pending') {
                            return (
                              <>
                                <Button disabled className="me-2">
                                  Offer sent
                                </Button>
                                <Button
                                  variant="outline-secondary"
                                  disabled={offeringKey !== null}
                                  onClick={() => void withdrawOffer(match)}
                                >
                                  Withdraw
                                </Button>
                              </>
                            )
                          }

                          // A withdrawn or declined offer for this
                          // pair can never be re-sent (the database
                          // refuses a second offer row), so a stale
                          // card still showing for the pair must not
                          // offer a button that only errors — the
                          // full state lives in "Offers you sent".
                          const sent = sentOffers.find(
                            (o) => `${o.trip_id}:${o.route_id}` === key,
                          )
                          if (sent?.offer_status === 'withdrawn') {
                            return <Badge bg="secondary">Offer withdrawn</Badge>
                          }
                          if (sent?.offer_status === 'declined') {
                            return <Badge bg="danger">Declined</Badge>
                          }

                          return (
                            <Button
                              disabled={offeringKey !== null}
                              onClick={() => void offerRide(match)}
                            >
                              {offeringKey === key ? 'Sending…' : 'Offer ride'}
                            </Button>
                          )
                        })()}
                      </Card.Body>
                    </Card>
                  </Col>
                ))}
          </Row>
        </>
      )}

      {canDrive && mode === 'driver' && sentOffers.length > 0 && (
        <div className="mt-4">
          <h2 className="h5">Offers you sent</h2>
          <ListGroup>
            {sentOffers.map((offer) => {
              const key = `${offer.trip_id}:${offer.route_id}`
              return (
                <ListGroup.Item
                  key={offer.offer_id}
                  className="d-flex justify-content-between align-items-center"
                >
                  <span>
                    {offer.rider_name ?? 'Rider'}
                    <span className="text-muted">
                      {' '}
                      · sent {new Date(offer.created_at).toLocaleString()}
                    </span>
                  </span>
                  <span className="d-flex align-items-center gap-2">
                    {offer.offer_status === 'pending' && (
                      <>
                        <Badge bg="warning" text="dark">
                          Offer sent
                        </Badge>
                        <Button
                          size="sm"
                          variant="outline-secondary"
                          disabled={offeringKey !== null}
                          onClick={() => void withdrawSentOffer(offer)}
                        >
                          {offeringKey === key ? 'Withdrawing…' : 'Withdraw'}
                        </Button>
                      </>
                    )}
                    {offer.offer_status === 'accepted' && (
                      <Badge bg="success">Offer accepted</Badge>
                    )}
                    {offer.offer_status === 'withdrawn' && (
                      <Badge bg="secondary">Withdrawn</Badge>
                    )}
                    {offer.offer_status === 'declined' && (
                      <Badge bg="danger">Declined</Badge>
                    )}
                  </span>
                </ListGroup.Item>
              )
            })}
          </ListGroup>
          <small className="text-muted">
            A withdrawn or declined offer can&apos;t be sent again for the
            same trip and route — that&apos;s a database rule, not a bug.
          </small>
        </div>
      )}
    </>
  )
}

// RideRequestForm: the old Let's Go page as a Home section. Saves the
// rider's route (after the payment-setup check and geocoding), then
// tells Home to reload the matches for the new route.
function RideRequestForm({ userId, onSaved, onPreviewRoute }: { userId: string; onSaved: () => void; onPreviewRoute: (origin: string, destination: string) => void }) {
  const [origin, setOrigin] = useState('')
  const [destination, setDestination] = useState('')
  const [departureDate, setDepartureDate] = useState('')
  const [departureTime, setDepartureTime] = useState('')
  const [seatsNeeded, setSeatsNeeded] = useState(1)
  const [searchRadius, setSearchRadius] = useState(5)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setError('')
    setSuccess('')
    setBusy(true)

    try {
      if (!departureDate || !departureTime) {
        throw new Error('Choose a departure date and time.')
      }

      const departure = new Date(
        `${departureDate}T${departureTime}`,
      )

      if (departure.getTime() <= Date.now()) {
        throw new Error('Departure time must be in the future.')
      }

      const paymentBlocker = await riderPaymentBlocker()
      if (paymentBlocker) {
        throw new Error(paymentBlocker)
      }

      const from = await geocode(origin)
      const to = await geocode(destination)

      const { error: insertError } = await supabase
        .from('rider_routes')
        .insert({
          rider_id: userId,
          departure_time: departure.toISOString(),
          seats_needed: seatsNeeded,
          search_radius_miles: searchRadius,

          origin_address: from.address,
          origin_latitude: from.latitude,
          origin_longitude: from.longitude,

          destination_address: to.address,
          destination_latitude: to.latitude,
          destination_longitude: to.longitude,
        })

      if (insertError) {
        throw new Error(insertError.message)
      }

      setOrigin('')
      setDestination('')
      setDepartureDate('')
      setDepartureTime('')
      setSeatsNeeded(1)
      setSearchRadius(5)
      setSuccess('Your ride request was saved. Matching drivers are shown below.')
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <h3 className="mt-4">Set your ride request</h3>

      <p className="text-muted">
        Tell us where you want to go, when you want to leave, and what kind
        of ride you need.
      </p>

      {error && <Alert variant="danger">{error}</Alert>}
      {success && <Alert variant="success">{success}</Alert>}

      <Card>
        <Card.Body>
          <Form onSubmit={submit}>
            <Row className="g-3">
              <Col md={6}>
                <Form.Label>Meeting spot</Form.Label>
                <Form.Control
                  required
                  disabled={busy}
                  placeholder="e.g. Daly City BART"
                  value={origin}
                  onChange={(e) => setOrigin(e.target.value)}
                />
              </Col>

              <Col md={6}>
                <Form.Label>Destination</Form.Label>
                <Form.Control
                  required
                  disabled={busy}
                  placeholder="e.g. San Jose State University"
                  value={destination}
                  onChange={(e) => setDestination(e.target.value)}
                />
              </Col>

              <Col md={6}>
                <Form.Label>Departure date</Form.Label>
                <Form.Control
                  type="date"
                  required
                  disabled={busy}
                  value={departureDate}
                  onChange={(e) => setDepartureDate(e.target.value)}
                />
              </Col>

              <Col md={6}>
                <Form.Label>Departure time</Form.Label>
                <Form.Control
                  type="time"
                  required
                  disabled={busy}
                  value={departureTime}
                  onChange={(e) => setDepartureTime(e.target.value)}
                />
              </Col>

              <Col md={6}>
                <Form.Label>Seats needed</Form.Label>
                <Form.Control
                  type="number"
                  min={1}
                  max={12}
                  required
                  disabled={busy}
                  value={seatsNeeded}
                  onChange={(e) => setSeatsNeeded(Number(e.target.value))}
                />
              </Col>

              <Col md={6}>
                <Form.Label>Matching radius</Form.Label>
                <Form.Select
                  disabled={busy}
                  value={searchRadius}
                  onChange={(e) => setSearchRadius(Number(e.target.value))}
                >
                  <option value={1}>Within 1 mile</option>
                  <option value={5}>Within 5 miles</option>
                  <option value={10}>Within 10 miles</option>
                  <option value={25}>Within 25 miles</option>
                </Form.Select>
              </Col>
            </Row>

            <Button type="submit" className="mt-4" disabled={busy}>
              {busy ? 'Saving…' : 'Find matching drivers'}
            </Button>
          </Form>
        </Card.Body>
      </Card>

      <Button
        type="button"
        variant="outline-primary"
        className="mt-3"
        disabled={!origin || !destination}
        onClick={() => onPreviewRoute(origin, destination)}
      >
        Preview route
      </Button>
    </>
  )
}

// PublishTripSection: the old Publish Route page as a Home section.
// The publish form (vehicle, addresses matched before confirming,
// fare estimate) and the driver's published-routes list with
// cancel, exactly as the page behaved.
interface Vehicle {
  vehicle_id: string
  make: string
  model: string
  seat_count: number
  mpg: number | null
  documents_status: string
  documents_exempt: boolean
}

// Whether a vehicle may be used to publish: the database refuses a
// trip insert unless the vehicle's documents are verified (or the
// vehicle is exempt) — checked again there, this only keeps the
// selector honest about it.
function vehicleEligible(v: Vehicle) {
  return v.documents_exempt || v.documents_status === 'verified'
}

interface PubTrip {
  trip_id: string
  trip_status: string
  departure_time: string
  available_seats: number
  origin_address: string
  destination_address: string
}

// Loads the driver's own trips for the list, leaving cancelled trips out
// of the view (they stay in the database, just not shown here).
function fetchTrips(userId: string) {
  return supabase
    .from('trips')
    .select('trip_id, trip_status, departure_time, available_seats, origin_address, destination_address')
    .eq('creator_id', userId)
    .neq('trip_status', 'cancelled')
    .order('departure_time', { ascending: false })
}

function PublishTripSection({ userId, onPublished, onPreviewRoute }: { userId: string; onPublished: () => void; onPreviewRoute: (origin: string, destination: string) => void }) {
  const [vehicles, setVehicles] = useState<Vehicle[]>([])
  const [trips, setTrips] = useState<PubTrip[]>([])
  const [vehicleId, setVehicleId] = useState('')
  const [origin, setOrigin] = useState('')
  const [destination, setDestination] = useState('')
  const [departure, setDeparture] = useState('')
  const [seats, setSeats] = useState(1)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [busy, setBusy] = useState(false)
  const [matched, setMatched] = useState<{ from: Place; to: Place } | null>(null)
  // Route distance and the region gas price fetched alongside the
  // address match, used only for the fare estimate shown before
  // confirming. The database recomputes the real fare at insert.
  const [routeMiles, setRouteMiles] = useState<number | null>(null)
  const [gasPrice, setGasPrice] = useState<number | null>(null)
  const [vehiclesLoading, setVehiclesLoading] = useState(true)
  const [cancellingId, setCancellingId] = useState<string | null>(null)

  // Reloads this driver's published trips for the list below.
  const loadTrips = useCallback(async () => {
    const { data, error } = await fetchTrips(userId)
    if (error) {
      setError(error.message)
      return
    }
    setTrips((data as PubTrip[]) ?? [])
  }, [userId])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const { data, error } = await supabase
          .from('vehicles')
          .select('vehicle_id, make, model, seat_count, mpg, documents_status, documents_exempt')
          .eq('user_id', userId)
        if (cancelled) return
        if (error) {
          setError(error.message)
        } else {
          const list = (data as Vehicle[]) ?? []
          setVehicles(list)
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load your vehicles.')
        }
      } finally {
        // The spinner must clear even if the query rejected, or the
        // section sits on "Loading your vehicles…" forever.
        if (!cancelled) setVehiclesLoading(false)
      }
      try {
        const { data, error } = await fetchTrips(userId)
        if (cancelled) return
        if (error) setError(error.message)
        else setTrips((data as PubTrip[]) ?? [])
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load your trips.')
        }
      }
    })()
    return () => { cancelled = true }
  }, [userId])

  const vehicle = vehicles.find((v) => v.vehicle_id === vehicleId)
  const maxSeats = vehicle ? Math.max(1, vehicle.seat_count - 1) : 1

  // Estimated fare per seat, mirroring the database formula
  // (distance / mpg x gas price / seats, $1.00 minimum), with the
  // 25 mpg default the database uses when a vehicle has none recorded.
  // Guarded: a cleared seats field reads as 0 and a recorded mpg of 0
  // would divide by zero, so both fall back instead of producing an
  // infinite or NaN estimate.
  const mpg = vehicle && vehicle.mpg != null && vehicle.mpg > 0 ? vehicle.mpg : 25
  const estimatedFarePerSeat =
    matched && routeMiles != null && gasPrice != null && vehicle && Number.isInteger(seats) && seats >= 1
      ? Math.max(1, (routeMiles / mpg) * gasPrice / seats)
      : null

  async function publish(e: FormEvent) {
    e.preventDefault()
    setError('')
    setSuccess('')
    if (!vehicleId) {
      setError('Choose a vehicle for this trip.')
      return
    }
    const chosen = vehicles.find((v) => v.vehicle_id === vehicleId)
    if (chosen && !vehicleEligible(chosen)) {
      setError("That vehicle's documents are not verified yet — finish its documents on the Vehicles page first.")
      return
    }
    if (new Date(departure).getTime() <= Date.now()) {
      setError('Departure time must be in the future.')
      return
    }
    setBusy(true)
    try {
      /*const payoutBlocker = await driverPayoutBlocker()
      if (payoutBlocker) {
        setError(payoutBlocker)
        return
      }*/
      if (!import.meta.env.DEV) {
        const payoutBlocker = await driverPayoutBlocker()

        if (payoutBlocker) {
          setError(payoutBlocker)
          return
        }
      }
      if (!matched) {
        const from = await geocode(origin)
        const to = await geocode(destination)
        const route = await getRoute(from, to)
        setRouteMiles(route?.distanceMiles ?? null)
        const { data: price } = await supabase.rpc('current_gas_price', { p_region: from.region })
        const priceNumber = Number(price)
        setGasPrice(price != null && Number.isFinite(priceNumber) ? priceNumber : null)
        setMatched({ from, to })
        return
      }
      const from = matched.from
      const to = matched.to
      const route = await getRoute(from, to)
      const { error } = await supabase.from('trips').insert({
        creator_id: userId,
        vehicle_id: vehicleId,
        departure_time: new Date(departure).toISOString(),
        available_seats: seats,
        origin_address: from.address,
        origin_latitude: from.latitude,
        origin_longitude: from.longitude,
        origin_region: from.region,
        destination_address: to.address,
        destination_latitude: to.latitude,
        destination_longitude: to.longitude,
        route_polyline: route?.polyline ?? null,
        total_distance: route?.distanceMiles ?? null,
        estimated_duration: route?.durationMinutes ?? null,
      })
      if (error) throw new Error(error.message)
      setSuccess('Route published! Riders nearby can now find it.')
      onPublished()
      setMatched(null)
      setRouteMiles(null)
      setGasPrice(null)
      setOrigin('')
      setDestination('')
      loadTrips()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.')
    } finally {
      setBusy(false)
    }
  }

  // Cancels one of this driver's published trips through the
  // database (which cascades to its requests), then refreshes both
  // this list and Home's matches — a cancelled trip's match cards
  // must not linger on Home. The busy state blocks a double click
  // from issuing the cancellation twice.
  async function cancelTrip(tripId: string) {
    setCancellingId(tripId)
    try {
      const { error } = await supabase.rpc('cancel_trip', { p_trip_id: tripId, p_reason: null })
      if (error) {
        setError(error.message)
      } else {
        void loadTrips()
        onPublished()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel the trip.')
    } finally {
      setCancellingId(null)
    }
  }

  if (vehiclesLoading) {
    return (
      <p className="mt-4">
        <Spinner animation="border" size="sm" /> Loading your vehicles…
      </p>
    )
  }

  if (vehicles.length === 0) {
    // A failed vehicle query also lands here with an empty list —
    // show the error, not the "you have no vehicle" message.
    if (error) {
      return (
        <Alert variant="danger" className="mt-4">
          {error}
        </Alert>
      )
    }
    return (
      <Alert variant="info" className="mt-4">
        You need a vehicle before you can publish a route. <Link to="/vehicles">Add one here</Link>.
      </Alert>
    )
  }

  return (
    <>
      <h3 className="mt-4">Publish a route</h3>
      {error && <Alert variant="danger">{error}</Alert>}
      {success && <Alert variant="success">{success}</Alert>}
      {matched && (
        <Alert variant="info">
          <div>
            <strong>Check the addresses we found:</strong>
          </div>
          <div>From: {matched.from.address}</div>
          <div>To: {matched.to.address}</div>
          {estimatedFarePerSeat != null && gasPrice != null && routeMiles != null && (
            <div>
              <strong>Estimated fare: ${estimatedFarePerSeat.toFixed(2)} per seat</strong>{' '}
              ({routeMiles.toFixed(1)} mi at ${gasPrice.toFixed(2)}/gal — the final fare is set when you publish.)
            </div>
          )}
          {estimatedFarePerSeat == null && (gasPrice == null || routeMiles == null) && (
            <div>Estimate unavailable — the fare is set when you publish.</div>
          )}
          <div>If either one is not the place you meant, edit it above and press Publish route again to re-check.</div>
        </Alert>
      )}
      <Card className="mb-4">
        <Card.Body>
          <Form onSubmit={publish}>
            <Row className="g-3">
              <Col md={6}>
                <Form.Label>Vehicle</Form.Label>
                <Form.Select
                  disabled={busy}
                  value={vehicleId}
                  onChange={(e) => {
                    setVehicleId(e.target.value)
                    setSeats(1)
                  }}
                >
                  <option value="">Select a vehicle…</option>
                  {vehicles.map((v) => (
                    <option key={v.vehicle_id} value={v.vehicle_id} disabled={!vehicleEligible(v)}>
                      {v.make} {v.model}
                      {vehicleEligible(v) ? '' : ' (documents not verified yet)'}
                    </option>
                  ))}
                </Form.Select>
                {vehicles.some((v) => !vehicleEligible(v)) && (
                  <Form.Text>
                    Vehicles with unverified documents can&apos;t be used yet — finish their
                    documents on the <Link to="/vehicles">Vehicles page</Link>.
                  </Form.Text>
                )}
              </Col>
              <Col md={6}>
                <Form.Label>Open seats for riders (max {maxSeats})</Form.Label>
                <Form.Control type="number" min={1} max={maxSeats} required disabled={busy} value={seats} onChange={(e) => setSeats(Number(e.target.value))} />
              </Col>
              <Col md={6}>
                <Form.Label>From</Form.Label>
                <Form.Control
                  required
                  disabled={busy}
                  placeholder="e.g. 50 Phelan Ave, San Francisco"
                  value={origin}
                  onChange={(e) => {
                    setOrigin(e.target.value)
                    setMatched(null)
                    setRouteMiles(null)
                    setGasPrice(null)
                  }}
                />
              </Col>
              <Col md={6}>
                <Form.Label>To</Form.Label>
                <Form.Control
                  required
                  disabled={busy}
                  placeholder="e.g. 1 Washington Sq, San Jose"
                  value={destination}
                  onChange={(e) => {
                    setDestination(e.target.value)
                    setMatched(null)
                    setRouteMiles(null)
                    setGasPrice(null)
                  }}
                />
              </Col>
              <Col md={6}>
                <Form.Label>Departure</Form.Label>
                <Form.Control type="datetime-local" required disabled={busy} value={departure} onChange={(e) => setDeparture(e.target.value)} />
              </Col>
            </Row>
            <Button type="submit" className="mt-3" disabled={busy || !vehicleId}>
              {busy ? 'Publishing…' : matched ? 'Confirm & publish' : 'Publish route'}
            </Button>
          </Form>
        </Card.Body>
      </Card>
      <Button
        type="button"
        variant="outline-primary"
        className="mt-3"
        disabled={!origin || !destination}
        onClick={() => onPreviewRoute(origin, destination)}
      >
        Preview route
      </Button>

      <h3>My published routes</h3>
      <ListGroup>
        {trips.length === 0 && <ListGroup.Item>Nothing published yet.</ListGroup.Item>}
        {trips.map((t) => (
          <ListGroup.Item key={t.trip_id} className="d-flex justify-content-between align-items-center">
            <div>
              <div>
                {t.origin_address} → {t.destination_address}
              </div>
              <small className="text-muted">
                {new Date(t.departure_time).toLocaleString()} · {t.available_seats} seats left{' '}
                <Badge bg={t.trip_status === 'posted' ? 'success' : 'secondary'}>{t.trip_status}</Badge>
              </small>
            </div>
            {t.trip_status === 'posted' && (
              <Button size="sm" variant="outline-danger" disabled={cancellingId !== null} onClick={() => cancelTrip(t.trip_id)}>
                Cancel
              </Button>
            )}
          </ListGroup.Item>
        ))}
      </ListGroup>
    </>
  )
}
