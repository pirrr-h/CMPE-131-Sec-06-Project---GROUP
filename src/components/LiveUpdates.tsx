import {
  Alert,
  Badge,
  Button,
  Card,
  ListGroup,
  Spinner,
} from 'react-bootstrap'
import { useLiveUpdates } from '../hooks/useLiveUpdates'

interface LiveUpdatesProps {
  userId: string
  tripId: string
}

export default function LiveUpdates({
  userId,
  tripId,
}: LiveUpdatesProps) {
  const {
    trip,
    notifications,
    loading,
    error,
    markNotificationRead,
  } = useLiveUpdates({
    userId,
    tripId,
    channelKey: 'notifications',
  })

  const unreadCount = notifications.filter(
    (notification) => !notification.read_at,
  ).length

  return (
    <Card className="mt-4 mb-4">
      <Card.Header className="d-flex justify-content-between">
        <strong>Live updates</strong>

        {unreadCount > 0 && (
          <Badge bg="primary">
            {unreadCount} new
          </Badge>
        )}
      </Card.Header>

      <Card.Body>
        {loading && (
          <p className="text-muted">
            <Spinner animation="border" size="sm" /> Loading updates…
          </p>
        )}

        {error && <Alert variant="danger">{error}</Alert>}

        {trip && (
          <p>
            Trip status:{' '}
            <Badge bg="success">
              {trip.trip_status}
            </Badge>
          </p>
        )}

        {!loading && notifications.length === 0 && (
          <p className="text-muted mb-0">
            No notifications yet.
          </p>
        )}
      </Card.Body>

      {notifications.length > 0 && (
        <ListGroup variant="flush">
          {notifications.map((notification) => (
            <ListGroup.Item
              key={notification.notification_id}
              className={!notification.read_at ? 'bg-light' : ''}
            >
              <div className="d-flex justify-content-between gap-3">
                <div>
                  <strong>{notification.title}</strong>

                  {notification.body && (
                    <div>{notification.body}</div>
                  )}

                  <small className="text-muted">
                    {new Date(
                      notification.created_at,
                    ).toLocaleString()}
                  </small>
                </div>

                {!notification.read_at && (
                  <Button
                    size="sm"
                    variant="outline-primary"
                    onClick={() =>
                      markNotificationRead(
                        notification.notification_id,
                      )
                    }
                  >
                    Mark read
                  </Button>
                )}
              </div>
            </ListGroup.Item>
          ))}
        </ListGroup>
      )}
    </Card>
  )
}
