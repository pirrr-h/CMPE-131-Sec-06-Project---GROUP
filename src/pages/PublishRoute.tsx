import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { Alert, Badge, Button, Card, Col, Form, ListGroup, Row } from 'react-bootstrap'
import MapView from '../components/MapView'
import { Link } from 'react-router-dom'
import { geocode, getRoute } from '../lib/geocode'
import type { Place } from '../lib/geocode'
import { supabase } from '../lib/supabase'
import { driverPayoutBlocker } from '../lib/paymentSetup'


interface Vehicle {
  vehicle_id: string
  make: string
  model: string
  seat_count: number
  mpg: number | null
}

interface Trip {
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

export default function PublishRoute({ userId }: { userId: string }) {
  const [vehicles, setVehicles] = useState<Vehicle[]>([])
  const [trips, setTrips] = useState<Trip[]>([])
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

  const loadTrips = useCallback(async () => {
    const { data } = await fetchTrips(userId)
    setTrips((data as Trip[]) ?? [])
  }, [userId])

  useEffect(() => {
    supabase
      .from('vehicles')
      .select('vehicle_id, make, model, seat_count, mpg')
      .eq('user_id', userId)
      .then(({ data }) => {
        const list = (data as Vehicle[]) ?? []
        setVehicles(list)
      })
    fetchTrips(userId).then(({ data }) => setTrips((data as Trip[]) ?? []))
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
    if (new Date(departure).getTime() <= Date.now()) {
      setError('Departure time must be in the future.')
      return
    }
    setBusy(true)
    try {
      const payoutBlocker = await driverPayoutBlocker()
      if (payoutBlocker) {
        setError(payoutBlocker)
        return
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

  async function cancelTrip(tripId: string) {
    const { error } = await supabase.from('trips').update({ trip_status: 'cancelled' }).eq('trip_id', tripId)
    if (error) setError(error.message)
    else loadTrips()
  }

  if (vehicles.length === 0) {
    return (
      <Alert variant="info" className="mt-4">
        You need a vehicle before you can publish a route. <Link to="/vehicles">Add one here</Link>.
      </Alert>
    )
  }

  return (
    <>
      <h2 className="mt-4">Publish a route</h2>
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
                  value={vehicleId}
                  onChange={(e) => {
                    setVehicleId(e.target.value)
                    setSeats(1)
                  }}
                >
                  <option value="">Select a vehicle…</option>
                  {vehicles.map((v) => (
                    <option key={v.vehicle_id} value={v.vehicle_id}>
                      {v.make} {v.model}
                    </option>
                  ))}
                </Form.Select>
              </Col>
              <Col md={6}>
                <Form.Label>Open seats for riders (max {maxSeats})</Form.Label>
                <Form.Control type="number" min={1} max={maxSeats} required value={seats} onChange={(e) => setSeats(Number(e.target.value))} />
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
                <Form.Control type="datetime-local" required value={departure} onChange={(e) => setDeparture(e.target.value)} />
              </Col>
            </Row>
            <Button type="submit" className="mt-3" disabled={busy || !vehicleId}>
              {busy ? 'Publishing…' : matched ? 'Confirm & publish' : 'Publish route'}
            </Button>
          </Form>
        </Card.Body>
      </Card>
      <MapView origin={origin} destination={destination} />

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
              <Button size="sm" variant="outline-danger" onClick={() => cancelTrip(t.trip_id)}>
                Cancel
              </Button>
            )}
          </ListGroup.Item>
        ))}
      </ListGroup>
    </>
  )
}
