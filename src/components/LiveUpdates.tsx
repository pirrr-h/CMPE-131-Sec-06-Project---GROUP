import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'

export interface DriverLocation {
  trip_id: string
  driver_id: string
  latitude: number
  longitude: number
  updated_at: string
}

export interface LiveTrip {
  trip_id: string
  origin_address: string
  destination_address: string
  origin_latitude: number
  origin_longitude: number
  destination_latitude: number
  destination_longitude: number
  trip_status: string
  departure_time: string
}

export interface LiveNotification {
  notification_id: string
  user_id: string
  type: string
  title: string
  body: string | null
  trip_id: string | null
  request_id: string | null
  read_at: string | null
  created_at: string
}

interface UseLiveUpdatesProps {
  userId: string
  tripId: string | null
  channelKey: string
}

export function useLiveUpdates({
  userId,
  tripId,
  channelKey,
}: UseLiveUpdatesProps) {
  const [trip, setTrip] = useState<LiveTrip | null>(null)
  const [driverLocation, setDriverLocation] =
    useState<DriverLocation | null>(null)
  const [notifications, setNotifications] = useState<LiveNotification[]>([])
  const [loading, setLoading] = useState(tripId !== null)
  const [error, setError] = useState('')

  // Resets the per-trip state the moment a different trip is picked
  // (or the trip is cleared), adjusted during render — React's
  // pattern for state that tracks a changed input — instead of
  // synchronously inside the effect below.
  const [trackedTripId, setTrackedTripId] = useState(tripId)
  if (tripId !== trackedTripId) {
    setTrackedTripId(tripId)
    setTrip(null)
    setDriverLocation(null)
    setError('')
    setLoading(tripId !== null)
  }

  useEffect(() => {
    if (!tripId) return

    let cancelled = false

    async function loadData() {
      setLoading(true)
      setError('')

      const [tripResult, locationResult, notificationResult] =
        await Promise.all([
          supabase
            .from('trips')
            .select(
              'trip_id, origin_address, destination_address, origin_latitude, origin_longitude, destination_latitude, destination_longitude, trip_status, departure_time',
            )
            .eq('trip_id', tripId)
            .maybeSingle(),

          supabase
            .from('driver_locations')
            .select(
              'trip_id, driver_id, latitude, longitude, updated_at',
            )
            .eq('trip_id', tripId)
            .order('updated_at', { ascending: false })
            .limit(1)
            .maybeSingle(),

          supabase
            .from('notifications')
            .select(
              'notification_id, user_id, type, title, body, trip_id, request_id, read_at, created_at',
            )
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(20),
        ])

      if (cancelled) return

      if (tripResult.error) {
        setError(tripResult.error.message)
      } else {
        setTrip(tripResult.data as LiveTrip | null)
      }

      if (!locationResult.error) {
        setDriverLocation(
          locationResult.data as DriverLocation | null,
        )
      }

      if (!notificationResult.error) {
        setNotifications(
          (notificationResult.data as LiveNotification[]) ?? [],
        )
      }

      setLoading(false)
    }

    void loadData()

    const channel = supabase
      .channel(`live-trip-${tripId}-${userId}-${channelKey}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'driver_locations',
          filter: `trip_id=eq.${tripId}`,
        },
        (payload) => {
          if (payload.eventType === 'DELETE') {
            setDriverLocation(null)
          } else {
            setDriverLocation(payload.new as DriverLocation)
          }
        },
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'trips',
          filter: `trip_id=eq.${tripId}`,
        },
        (payload) => {
          setTrip(payload.new as LiveTrip)
        },
      )
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${userId}`,
        },
        (payload) => {
          setNotifications((current) => [
            payload.new as LiveNotification,
            ...current,
          ])
        },
      )
      .subscribe()

    return () => {
      cancelled = true
      supabase.removeChannel(channel)
    }
  }, [userId, tripId, channelKey])

  async function markNotificationRead(notificationId: string) {
    const { error: updateError } = await supabase
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('notification_id', notificationId)
      .eq('user_id', userId)

    if (updateError) {
      setError(updateError.message)
      return
    }

    setNotifications((current) =>
      current.map((notification) =>
        notification.notification_id === notificationId
          ? {
              ...notification,
              read_at: new Date().toISOString(),
            }
          : notification,
      ),
    )
  }

  return {
    trip,
    driverLocation,
    notifications,
    loading,
    error,
    markNotificationRead,
  }
}
