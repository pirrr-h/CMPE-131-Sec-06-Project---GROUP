import { useEffect, useRef, useState } from 'react'
import mapboxgl from 'mapbox-gl'
import 'mapbox-gl/dist/mapbox-gl.css'
import type { Feature, LineString } from 'geojson'
import { useLiveUpdates } from '../hooks/useLiveUpdates'

export interface HomeMapMarker {
  id: string
  longitude: number
  latitude: number
  title: string
  details?: string
  color?: string
}

// A route-preview request from one of the Home forms: the two
// address strings to draw, plus a counter that makes every click a
// new request even when the addresses did not change.
export interface RoutePreview {
  origin: string
  destination: string
  requestId: number
}

interface HomeMapProps {
  markers: HomeMapMarker[]
  emptyMessage?: string
  onMarkerClick?: (marker: HomeMapMarker) => void
  preview: RoutePreview | null
  onClosePreview: () => void
  userId: string
  liveTripId: string | null
}

interface Coordinates {
  longitude: number
  latitude: number
}

const token = import.meta.env.VITE_MAPBOX_TOKEN as string | undefined

// Looks one address up through the Mapbox geocoding API and returns
// its coordinates.
async function geocodeAddress(address: string): Promise<Coordinates> {
  const response = await fetch(
    `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(
      address,
    )}.json?limit=1&access_token=${token}`,
  )

  if (!response.ok) {
    throw new Error('Could not look up the address.')
  }

  const data = await response.json()
  const coordinates = data.features?.[0]?.center

  if (!coordinates) {
    throw new Error(`Address not found: ${address}`)
  }

  return {
    longitude: coordinates[0],
    latitude: coordinates[1],
  }
}

// HomeMap: the single map on the Home page (Kyaw's call, 2026-11-30:
// one map only). It shows, in priority order, the live accepted trip
// (pickup, destination, moving driver marker), a route preview the
// user asked a form for, or the match markers — never more than one
// Mapbox instance. It replaces the old HomeMap (matches only),
// MapView (form route previews) and LiveMap (live trip), which each
// created their own map.
export default function HomeMap({
  markers,
  emptyMessage = 'No matches found yet.',
  onMarkerClick,
  preview,
  onClosePreview,
  userId,
  liveTripId,
}: HomeMapProps) {
  const container = useRef<HTMLDivElement | null>(null)
  const map = useRef<mapboxgl.Map | null>(null)
  const matchMarkers = useRef<mapboxgl.Marker[]>([])
  const previewMarkers = useRef<mapboxgl.Marker[]>([])
  const endpointMarkers = useRef<mapboxgl.Marker[]>([])
  const driverMarker = useRef<mapboxgl.Marker | null>(null)
  const previewSeq = useRef(0)
  const [ready, setReady] = useState(false)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState('')

  const {
    trip: liveTrip,
    driverLocation,
    loading: liveLoading,
    error: liveError,
  } = useLiveUpdates({ userId, tripId: liveTripId, channelKey: 'map' })

  // What the map is currently showing: a loaded live trip beats a
  // route preview, which beats the match markers.
  const view: 'live' | 'preview' | 'matches' =
    liveTrip !== null ? 'live' : preview !== null ? 'preview' : 'matches'

  // Creates the one Mapbox instance, once, and tears it and every
  // marker down when the component unmounts.
  useEffect(() => {
    if (!token || !container.current || map.current) return

    mapboxgl.accessToken = token

    map.current = new mapboxgl.Map({
      container: container.current,
      style: 'mapbox://styles/mapbox/streets-v12',
      center: [-122.4194, 37.7749],
      zoom: 9,
    })

    map.current.addControl(new mapboxgl.NavigationControl(), 'top-right')

    map.current.on('load', () => setReady(true))

    return () => {
      matchMarkers.current.forEach((marker) => marker.remove())
      previewMarkers.current.forEach((marker) => marker.remove())
      endpointMarkers.current.forEach((marker) => marker.remove())
      driverMarker.current?.remove()
      map.current?.remove()
      map.current = null
      setReady(false)
    }
  }, [])

  // Leaving the page invalidates any preview fetch still in flight,
  // so it cannot draw onto a map that no longer exists.
  useEffect(() => {
    return () => {
      previewSeq.current += 1
    }
  }, [])

  // Draws the match markers while the matches view is active, and
  // clears them as soon as another view takes over.
  useEffect(() => {
    if (!ready || !map.current) return

    const currentMap = map.current

    matchMarkers.current.forEach((marker) => marker.remove())
    matchMarkers.current = []

    if (view !== 'matches') return

    const bounds = new mapboxgl.LngLatBounds()

    markers.forEach((markerInfo) => {
      // The popup content is built as DOM nodes with textContent,
      // never as an HTML string: the title and details carry user
      // names and vehicle text, and interpolating them into HTML
      // would let a crafted name inject markup into other users'
      // sessions.
      const popupContent = document.createElement('div')
      const titleEl = document.createElement('strong')
      titleEl.textContent = markerInfo.title
      popupContent.appendChild(titleEl)
      if (markerInfo.details) {
        const detailsEl = document.createElement('div')
        detailsEl.textContent = markerInfo.details
        popupContent.appendChild(detailsEl)
      }

      const marker = new mapboxgl.Marker({
        color: markerInfo.color ?? '#2563eb',
      })
        .setLngLat([markerInfo.longitude, markerInfo.latitude])
        .setPopup(
          new mapboxgl.Popup({ offset: 25 }).setDOMContent(popupContent),
        )
        .addTo(currentMap)

      marker.getElement().addEventListener('click', () => {
        onMarkerClick?.(markerInfo)
      })

      matchMarkers.current.push(marker)
      bounds.extend([markerInfo.longitude, markerInfo.latitude])
    })

    if (markers.length > 0) {
      currentMap.fitBounds(bounds, {
        padding: 80,
        maxZoom: 12,
        duration: 700,
      })
    }
  }, [markers, ready, onMarkerClick, view])

  // Draws the requested route preview (geocode both addresses, fetch
  // the driving route, draw the line and the two end markers) while
  // the preview view is active, and removes the line and markers
  // when the preview closes or another view takes over.
  useEffect(() => {
    if (!ready || !map.current) return

    const currentMap = map.current

    // Every run of this effect — including a run that only clears,
    // because the view moved on — invalidates any preview fetch
    // still in flight, so a stale fetch can never draw its route
    // onto the live-trip or matches view that replaced the preview.
    const seq = ++previewSeq.current

    previewMarkers.current.forEach((marker) => marker.remove())
    previewMarkers.current = []

    const routeSource = currentMap.getSource('route') as
      | mapboxgl.GeoJSONSource
      | undefined
    routeSource?.setData({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: [] },
    })

    if (view !== 'preview' || !preview) return

    const { origin, destination } = preview
    // The busy/error reset is part of starting the fetch this effect
    // exists to run; the set-state-in-effect rule flags it anyway,
    // so it is disabled for these lines (same pattern as Home).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPreviewBusy(true)
    setPreviewError('')

    // Fetches and draws the preview route; a newer preview request
    // or a view change makes this run stale, and it then draws
    // nothing.
    async function drawPreview() {
      try {
        const from = await geocodeAddress(origin)
        const to = await geocodeAddress(destination)

        const routeResponse = await fetch(
          `https://api.mapbox.com/directions/v5/mapbox/driving/` +
            `${from.longitude},${from.latitude};` +
            `${to.longitude},${to.latitude}` +
            `?geometries=geojson&overview=full&access_token=${token}`,
        )

        if (!routeResponse.ok) {
          throw new Error('Could not calculate the route.')
        }

        const routeData = await routeResponse.json()
        const route = routeData.routes?.[0]

        if (!route) {
          throw new Error('No driving route was found.')
        }

        if (seq !== previewSeq.current || !map.current) return

        const coordinates = route.geometry.coordinates as [number, number][]

        const geoJson: Feature<LineString> = {
          type: 'Feature',
          properties: {},
          geometry: {
            type: 'LineString',
            coordinates,
          },
        }

        const current = map.current

        if (current.getSource('route')) {
          ;(current.getSource('route') as mapboxgl.GeoJSONSource).setData(
            geoJson,
          )
        } else {
          current.addSource('route', {
            type: 'geojson',
            data: geoJson,
          })

          current.addLayer({
            id: 'route',
            type: 'line',
            source: 'route',
            paint: {
              'line-color': '#2563eb',
              'line-width': 5,
              'line-opacity': 0.85,
            },
          })
        }

        previewMarkers.current = [
          new mapboxgl.Marker({ color: '#16a34a' })
            .setLngLat([from.longitude, from.latitude])
            .setPopup(new mapboxgl.Popup().setText('Origin'))
            .addTo(current),

          new mapboxgl.Marker({ color: '#dc2626' })
            .setLngLat([to.longitude, to.latitude])
            .setPopup(new mapboxgl.Popup().setText('Destination'))
            .addTo(current),
        ]

        const bounds = new mapboxgl.LngLatBounds()

        coordinates.forEach((coordinate) => {
          bounds.extend(coordinate)
        })

        current.fitBounds(bounds, {
          padding: 60,
          duration: 800,
        })
      } catch (err) {
        if (seq === previewSeq.current) {
          setPreviewError(
            err instanceof Error ? err.message : 'Something went wrong.',
          )
        }
      } finally {
        if (seq === previewSeq.current) setPreviewBusy(false)
      }
    }

    void drawPreview()
  }, [preview, ready, view])

  // The live trip's endpoint coordinates as plain numbers (null when
  // there is no live trip): the marker effect below keys on these,
  // so a realtime trip update that changes anything else does not
  // redraw the markers or yank the camera back to the route bounds.
  // A null coordinate must stay null here: Number(null) is 0, which
  // is finite and would pass the marker effect's checks, planting
  // the endpoint at 0,0 in the Gulf of Guinea.
  const originLng =
    liveTrip !== null && view === 'live' && liveTrip.origin_longitude != null
      ? Number(liveTrip.origin_longitude)
      : null
  const originLat =
    liveTrip !== null && view === 'live' && liveTrip.origin_latitude != null
      ? Number(liveTrip.origin_latitude)
      : null
  const destLng =
    liveTrip !== null && view === 'live' && liveTrip.destination_longitude != null
      ? Number(liveTrip.destination_longitude)
      : null
  const destLat =
    liveTrip !== null && view === 'live' && liveTrip.destination_latitude != null
      ? Number(liveTrip.destination_latitude)
      : null

  // Draws the live trip's pickup and destination markers while the
  // live view is active, and removes them when it ends.
  useEffect(() => {
    if (
      !map.current ||
      !ready ||
      originLng === null ||
      originLat === null ||
      destLng === null ||
      destLat === null ||
      !Number.isFinite(originLng) ||
      !Number.isFinite(originLat) ||
      !Number.isFinite(destLng) ||
      !Number.isFinite(destLat)
    ) {
      endpointMarkers.current.forEach((marker) => marker.remove())
      endpointMarkers.current = []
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

    endpointMarkers.current = [pickupMarker, destinationMarker]

    const bounds = new mapboxgl.LngLatBounds()
    bounds.extend(origin)
    bounds.extend(destination)

    map.current.fitBounds(bounds, {
      padding: 70,
      duration: 700,
    })
  }, [originLng, originLat, destLng, destLat, ready])

  // Keeps the live driver marker on the map at the driver's latest
  // reported position while the live view is active. Whenever there
  // is no valid position — the view moved on, a new live trip has
  // not reported a location yet, or the coordinates are not finite
  // numbers — the marker comes off, so a previous trip's driver can
  // never linger on a new trip's map.
  useEffect(() => {
    // Null coordinates become NaN here on purpose: Number(null)
    // would be 0, a finite value that plants the marker at 0,0.
    const lng =
      driverLocation && driverLocation.longitude != null
        ? Number(driverLocation.longitude)
        : NaN
    const lat =
      driverLocation && driverLocation.latitude != null
        ? Number(driverLocation.latitude)
        : NaN

    if (
      !map.current ||
      !ready ||
      view !== 'live' ||
      !Number.isFinite(lng) ||
      !Number.isFinite(lat)
    ) {
      driverMarker.current?.remove()
      driverMarker.current = null
      return
    }

    const position: [number, number] = [lng, lat]

    if (!driverMarker.current) {
      driverMarker.current = new mapboxgl.Marker({
        color: '#2563eb',
      })
        .setLngLat(position)
        .setPopup(new mapboxgl.Popup().setText('Driver location'))
        .addTo(map.current)
    } else {
      driverMarker.current.setLngLat(position)
    }
  }, [driverLocation, ready, view])

  if (!token) {
    return (
      <div className="alert alert-warning">
        Missing <code>VITE_MAPBOX_TOKEN</code> in your environment file.
      </div>
    )
  }

  return (
    <div>
      <div className="position-relative">
        {view === 'matches' && markers.length === 0 && (
          <div
            className="position-absolute top-0 start-0 m-3 alert alert-info"
            style={{ zIndex: 2 }}
          >
            {emptyMessage}
          </div>
        )}

        {view === 'preview' && (
          <div
            className="position-absolute top-0 start-0 m-3 alert alert-info d-flex align-items-center gap-2"
            style={{ zIndex: 2 }}
          >
            <span>
              {previewBusy ? 'Loading route preview…' : 'Route preview'}
            </span>
            <button
              type="button"
              className="btn btn-sm btn-outline-secondary"
              onClick={onClosePreview}
            >
              Back to matches
            </button>
          </div>
        )}

        {view === 'live' && liveTrip && (
          <div
            className="position-absolute top-0 start-0 m-3 alert alert-info"
            style={{ zIndex: 2 }}
          >
            Live trip: {liveTrip.origin_address} →{' '}
            {liveTrip.destination_address}
          </div>
        )}

        <div
          ref={container}
          style={{
            width: '100%',
            height: '520px',
            borderRadius: '8px',
            overflow: 'hidden',
          }}
        />
      </div>

      {previewError && view === 'preview' && (
        <div className="alert alert-danger mt-2">{previewError}</div>
      )}

      {liveTripId !== null && liveLoading && (
        <p className="text-muted mt-2">Loading live trip map…</p>
      )}

      {liveTripId !== null && liveError && (
        <div className="alert alert-danger mt-2">{liveError}</div>
      )}

      {view === 'live' && (
        <small className="text-muted d-block mt-2">
          {driverLocation
            ? `Driver location updated ${new Date(
                driverLocation.updated_at,
              ).toLocaleTimeString()}`
            : 'Waiting for driver location…'}
        </small>
      )}
    </div>
  )
}
