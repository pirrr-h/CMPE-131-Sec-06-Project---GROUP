import { useEffect, useRef, useState } from 'react'
import mapboxgl from 'mapbox-gl'
import 'mapbox-gl/dist/mapbox-gl.css'
import { useLiveUpdates } from '../hooks/useLiveUpdates'

const token = import.meta.env.VITE_MAPBOX_TOKEN as string | undefined

interface LiveMapProps {
  userId: string
  tripId: string
}

export default function LiveMap({
  userId,
  tripId,
}: LiveMapProps) {
  const mapContainer = useRef<HTMLDivElement | null>(null)
  const map = useRef<mapboxgl.Map | null>(null)
  const driverMarker = useRef<mapboxgl.Marker | null>(null)
  const endpointMarkers = useRef<mapboxgl.Marker[]>([])

  const [mapReady, setMapReady] = useState(false)
  const [mapError, setMapError] = useState('')

  const {
    trip,
    driverLocation,
    loading,
    error,
  } = useLiveUpdates({
    userId,
    tripId,
    channelKey: 'map',
  })

  // Whether a trip is loaded at all, as a plain boolean: the map is
  // created once when loading finishes and a trip exists, and the
  // trip object's identity changes on every realtime update, so the
  // effect below keys on this flag instead of the trip itself.
  const hasTrip = trip !== null

  useEffect(() => {
    if (
      !token ||
      loading ||
      !hasTrip ||
      !mapContainer.current ||
      map.current
    ) {
      return
    }

    try {
      mapboxgl.accessToken = token

      const currentMap = new mapboxgl.Map({
        container: mapContainer.current,
        style: 'mapbox://styles/mapbox/streets-v12',
        center: [-122.4194, 37.7749],
        zoom: 10,
      })

      map.current = currentMap

      currentMap.addControl(
        new mapboxgl.NavigationControl(),
        'top-right',
      )

      currentMap.on('load', () => {
        currentMap.resize()
        setMapReady(true)
      })

      currentMap.on('error', (event) => {
        setMapError(
          event.error?.message ?? 'Mapbox failed to load.',
        )
      })
    } catch (mapException) {
      const message =
        mapException instanceof Error
          ? mapException.message
          : 'Could not initialize Mapbox.'
      // Deferred to a microtask so the failure is reported after the
      // effect returns, not synchronously inside it.
      queueMicrotask(() => setMapError(message))
    }

    return () => {
      driverMarker.current?.remove()
      driverMarker.current = null
      endpointMarkers.current.forEach((marker) => marker.remove())
      endpointMarkers.current = []
      map.current?.remove()
      map.current = null
      setMapReady(false)
      setMapError('')
    }
  }, [loading, hasTrip])

  // The trip's endpoint coordinates as plain numbers (null when there
  // is no trip or a coordinate is missing): the marker effect below
  // keys on these, so a realtime trip update that changes anything
  // else (status, reconfirm flags) does not redraw the markers or
  // yank the camera back to the route bounds.
  const originLng = trip ? Number(trip.origin_longitude) : null
  const originLat = trip ? Number(trip.origin_latitude) : null
  const destLng = trip ? Number(trip.destination_longitude) : null
  const destLat = trip ? Number(trip.destination_latitude) : null

  useEffect(() => {
    if (
      !map.current ||
      !mapReady ||
      originLng === null ||
      originLat === null ||
      destLng === null ||
      destLat === null ||
      !Number.isFinite(originLng) ||
      !Number.isFinite(originLat) ||
      !Number.isFinite(destLng) ||
      !Number.isFinite(destLat)
    ) {
      return
    }

    const origin: [number, number] = [originLng, originLat]

    const destination: [number, number] = [destLng, destLat]

    endpointMarkers.current.forEach((marker) => marker.remove())

    const pickupMarker = new mapboxgl.Marker({ color: '#16a34a' })
      .setLngLat(origin)
      .setPopup(new mapboxgl.Popup().setText('Pickup'))
      .addTo(map.current)

    const destinationMarker = new mapboxgl.Marker({
      color: '#dc2626',
    })
      .setLngLat(destination)
      .setPopup(new mapboxgl.Popup().setText('Destination'))
      .addTo(map.current)

    endpointMarkers.current = [
      pickupMarker,
      destinationMarker,
    ]

    const bounds = new mapboxgl.LngLatBounds()
    bounds.extend(origin)
    bounds.extend(destination)

    map.current.fitBounds(bounds, {
      padding: 70,
      duration: 700,
    })
  }, [originLng, originLat, destLng, destLat, mapReady])

  useEffect(() => {
    if (!map.current || !mapReady || !driverLocation) return

    const position: [number, number] = [
      Number(driverLocation.longitude),
      Number(driverLocation.latitude),
    ]

    if (!driverMarker.current) {
      driverMarker.current = new mapboxgl.Marker({
        color: '#2563eb',
      })
        .setLngLat(position)
        .setPopup(
          new mapboxgl.Popup().setText('Driver location'),
        )
        .addTo(map.current)
    } else {
      driverMarker.current.setLngLat(position)
    }
  }, [driverLocation, mapReady])

  if (!token) {
    return (
      <div className="alert alert-warning mt-3">
        Missing <code>VITE_MAPBOX_TOKEN</code>.
      </div>
    )
  }

  if (loading) {
    return <p>Loading live trip map…</p>
  }

  if (error) {
    return <div className="alert alert-danger">{error}</div>
  }

  if (!trip) {
    return (
      <div className="alert alert-info">
        No accepted trip found.
      </div>
    )
  }

  return (
    <section className="mt-4">
      <h3>Live trip map</h3>

      <p className="text-muted">
        {trip.origin_address} → {trip.destination_address}
      </p>

      {mapError && (
        <div className="alert alert-danger">
          {mapError}
        </div>
      )}

      <div
        ref={mapContainer}
        style={{
          width: '100%',
          height: '420px',
          minHeight: '420px',
          backgroundColor: '#e5e7eb',
          borderRadius: '8px',
          overflow: 'hidden',
        }}
      />

      <small className="text-muted d-block mt-2">
        {driverLocation
          ? `Driver location updated ${new Date(
              driverLocation.updated_at,
            ).toLocaleTimeString()}`
          : 'Waiting for driver location…'}
      </small>
    </section>
  )
}
