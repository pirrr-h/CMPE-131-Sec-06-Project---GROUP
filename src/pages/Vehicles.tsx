import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Alert, Badge, Button, Card, Col, Form, ListGroup, Row } from 'react-bootstrap'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import type {
  DocFields,
  DriverOverview,
  OverviewVehicle,
  VehicleDocType,
} from '../lib/driverVerification'
import {
  deriveVehicleStatus,
  evaluateDocument,
  getDriverOverview,
  getLicenseStatus,
  startLicenseVerification,
  submitVehicleDocument,
  todayIso,
  uploadVehicleDocumentFile,
} from '../lib/driverVerification'

interface Vehicle {
  vehicle_id: string
  make: string
  model: string
  year: number
  seat_count: number
  car_type: string
  documents_status: string
  documents_exempt: boolean
}

interface DocFormState {
  docType: VehicleDocType
  holderName: string
  vin: string
  expiryDate: string
  file: File | null
  busy: boolean
  message: string
  // Bumped after a successful submit and used as the file input's
  // key, so the uncontrolled input remounts empty — clearing the
  // file state alone leaves the picked filename on screen.
  fileKey: number
}

// Queries the vehicles table for this user's vehicles.
function fetchVehicles(userId: string) {
  return supabase
    .from('vehicles')
    .select('vehicle_id, make, model, year, seat_count, car_type, documents_status, documents_exempt')
    .eq('user_id', userId)
}

// Blank document-form state for one vehicle.
function blankDocForm(): DocFormState {
  return {
    docType: 'registration',
    holderName: '',
    vin: '',
    expiryDate: '',
    file: null,
    busy: false,
    message: '',
    fileKey: 0,
  }
}

// Human label for a document type value.
function docTypeLabel(docType: string) {
  if (docType === 'registration') return 'Registration'
  if (docType === 'rental_agreement') return 'Rental agreement'
  if (docType === 'insurance') return 'Insurance'
  return docType
}

// Badge color for a document or vehicle status value.
function statusVariant(status: string) {
  if (status === 'passed' || status === 'verified') return 'success'
  if (status === 'failed') return 'danger'
  if (status === 'needs_review') return 'warning'
  return 'secondary'
}

// Vehicles page: license verification, the user's vehicles, and each
// vehicle's ownership / insurance document checks.
export default function Vehicles({ userId }: { userId: string }) {
  const [vehicles, setVehicles] = useState<Vehicle[]>([])
  const [overview, setOverview] = useState<DriverOverview | null>(null)
  const [profileName, setProfileName] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [make, setMake] = useState('')
  const [model, setModel] = useState('')
  const [year, setYear] = useState(new Date().getFullYear() - 5)
  const [seatCount, setSeatCount] = useState(5)
  const [carType, setCarType] = useState('sedan')
  const [mpg, setMpg] = useState('')
  const [carApiBusy, setCarApiBusy] = useState(false)
  const [carApiMessage, setCarApiMessage] = useState('')
  const [carApiVerified, setCarApiVerified] = useState(false)
  const [licenseBusy, setLicenseBusy] = useState(false)
  const [licenseNote, setLicenseNote] = useState('')
  const [docForms, setDocForms] = useState<Record<string, DocFormState>>({})
  const [vinDrafts, setVinDrafts] = useState<Record<string, string>>({})
  const [addingVehicle, setAddingVehicle] = useState(false)
  const [savingVinId, setSavingVinId] = useState<string | null>(null)

  // Reloads the user's plain vehicle list into state.
  // Data generation: bumped when the page's session ends (unmount
  // or user change), so a load started earlier can never write its
  // results — or its error — into a newer session.
  const dataGenRef = useRef(0)

  const loadVehicles = useCallback(async () => {
    const gen = dataGenRef.current
    try {
      const { data, error } = await fetchVehicles(userId)
      if (gen !== dataGenRef.current) return
      if (error) setError(error.message)
      else setVehicles(data as Vehicle[])
    } catch (err) {
      if (gen === dataGenRef.current) {
        setError(err instanceof Error ? err.message : 'Could not load vehicles.')
      }
    }
  }, [userId])

  // Reloads the verification overview (license state + vehicles with
  // their documents) from the driver-verification function.
  const loadOverview = useCallback(async () => {
    const gen = dataGenRef.current
    try {
      const data = await getDriverOverview()
      if (gen !== dataGenRef.current) return
      setOverview(data)
    } catch (err) {
      if (gen === dataGenRef.current) {
        setError(err instanceof Error ? err.message : 'Could not load verification state.')
      }
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    fetchVehicles(userId).then(({ data, error }) => {
      if (cancelled) return
      if (error) setError(error.message)
      else setVehicles(data as Vehicle[])
    })
    supabase
      .from('users')
      .select('full_name')
      .eq('user_id', userId)
      .single()
      .then(({ data }) => {
        if (!cancelled) setProfileName((data?.full_name as string | null) ?? null)
      })
    // Sync the license state first (this is where an identity scan that
    // used a driver license gets adopted, and where a finished license
    // scan lands), then load the overview that displays it.
    getLicenseStatus()
      .then((status) => {
        if (!cancelled && status.adoptedFromIdentity) {
          setLicenseNote('Your identity check used a driver license, so this step was already done.')
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) void loadOverview()
      })
    return () => {
      cancelled = true
      dataGenRef.current += 1
    }
  }, [userId, loadOverview])

  // Starts the license scan: asks the function for the hosted Stripe
  // URL and sends the browser there, returning to this page afterwards.
  async function startLicense() {
    setLicenseBusy(true)
    setError('')
    try {
      const res = await startLicenseVerification(`${window.location.origin}/vehicles`)
      if (res.url) {
        window.location.href = res.url
        return
      }
      if (res.licenseVerified) {
        setLicenseNote('Your identity check used a driver license, so this step was already done.')
        await loadOverview()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start license verification.')
    } finally {
      setLicenseBusy(false)
    }
  }

  // Inserts the form's vehicle for the user, then clears the form and
  // reloads both lists.
  async function add(e: FormEvent) {
    e.preventDefault()
    if (addingVehicle) return
    setError('')
    setCarApiMessage('')
    setAddingVehicle(true)
    try {
      const lookup = await lookupVehicle()
      if (!lookup) return

      const { error } = await supabase.from('vehicles').insert({
        user_id: userId,
        make,
        model,
        year,
        seat_count: seatCount,
        car_type: carType,
        mpg: mpg ? Number(mpg) : null,
      })
      if (error) {
        setError(error.message)
        return
      }
      setMake('')
      setModel('')
      setMpg('')
      setCarApiVerified(false)
      void loadVehicles()
      void loadOverview()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the vehicle.')
    } finally {
      setAddingVehicle(false)
    }
  }

  async function lookupVehicle(): Promise<boolean> {
    if (carApiBusy) return false
    if (!make.trim() || !model.trim() || !year) {
      setCarApiMessage('Enter the vehicle year, make, and model first.')
      return false
    }

    setCarApiBusy(true)
    setCarApiMessage('')
    try {
      const { data, error } = await supabase.functions.invoke('get-vehicle-mpg', {
        body: { year, make: make.trim(), model: model.trim() },
      })
      if (error) throw new Error(error.message)
      if (!data?.mpg || Number(data.mpg) <= 0) {
        throw new Error('CarAPI did not return valid MPG data for this vehicle.')
      }

      const returnedMake = String(data.make ?? make).trim()
      const returnedModel = String(data.model ?? model).trim()
      setMake(returnedMake)
      setModel(returnedModel)
      setMpg(String(data.mpg))
      setCarApiVerified(true)
      setCarApiMessage(
        `CarAPI verified ${year} ${returnedMake} ${returnedModel} and found ${data.mpg} MPG.`,
      )
      return true
    } catch (err) {
      setCarApiVerified(false)
      setCarApiMessage(
        err instanceof Error ? err.message : 'CarAPI could not verify this vehicle.',
      )
      return false
    } finally {
      setCarApiBusy(false)
      setAddingVehicle(false)
    }
  }

  // Reads one vehicle's document-form state, creating it on first use.
  function docFormFor(vehicleId: string): DocFormState {
    return docForms[vehicleId] ?? blankDocForm()
  }

  // Patches one vehicle's document-form state. The merge reads the
  // previous state inside the updater — reading the render-closure
  // copy instead could overwrite a newer patch with stale fields.
  function patchDocForm(vehicleId: string, patch: Partial<DocFormState>) {
    setDocForms((prev) => ({
      ...prev,
      [vehicleId]: { ...(prev[vehicleId] ?? blankDocForm()), ...patch },
    }))
  }

  // Stores the file picked for one vehicle's document form.
  function onDocFile(vehicleId: string, file: File | null) {
    patchDocForm(vehicleId, { file })
  }

  // Saves the VIN typed for a vehicle onto the vehicle row.
  async function saveVin(vehicle: OverviewVehicle) {
    const vin = (vinDrafts[vehicle.vehicle_id] ?? '').trim()
    if (!vin || savingVinId !== null) return
    setSavingVinId(vehicle.vehicle_id)
    try {
      const { error } = await supabase.from('vehicles').update({ vin }).eq('vehicle_id', vehicle.vehicle_id)
      if (error) setError(error.message)
      else void loadOverview()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the VIN.')
    } finally {
      setSavingVinId(null)
    }
  }

  // Uploads the picked document file, pre-checks the typed fields in
  // the browser, then asks the function to record and verify them.
  async function submitDoc(vehicle: OverviewVehicle, e: FormEvent) {
    e.preventDefault()
    const form = docFormFor(vehicle.vehicle_id)
    if (form.busy) return
    if (!form.file) {
      patchDocForm(vehicle.vehicle_id, { message: 'Pick the document photo or scan first.' })
      return
    }
    const fields: DocFields = {
      docType: form.docType,
      holderName: form.holderName.trim(),
      vin: form.vin.trim(),
      expiryDate: form.expiryDate.trim(),
    }
    const precheck = evaluateDocument({
      fields,
      licenseName: overview?.licenseName ?? null,
      profileName,
      vehicleVin: vehicle.vin,
      today: todayIso(),
    })
    if (!precheck.passed) {
      patchDocForm(vehicle.vehicle_id, { message: `Check the fields: ${precheck.problems.join('; ')}.` })
      return
    }
    patchDocForm(vehicle.vehicle_id, { busy: true, message: '' })
    try {
      const storagePath = await uploadVehicleDocumentFile(userId, vehicle.vehicle_id, fields.docType, form.file)
      const result = await submitVehicleDocument({ vehicleId: vehicle.vehicle_id, storagePath, fields })
      patchDocForm(vehicle.vehicle_id, {
        busy: false,
        file: null,
        fileKey: form.fileKey + 1,
        message: `Saved: ${result.docStatus}. ${result.notes}`,
      })
      void loadOverview()
    } catch (err) {
      // Deliberately no storage cleanup here: the verification
      // function inserts the document record before its later steps
      // (VIN set, status refresh), so a client-side failure does not
      // prove nothing was recorded — deleting the file could break
      // a committed record. An unreferenced file in the private
      // bucket is harmless by comparison.
      patchDocForm(vehicle.vehicle_id, {
        busy: false,
        message: err instanceof Error ? err.message : 'Could not save the document.',
      })
    }
  }

  const licenseVerified = overview?.licenseVerified ?? false

  return (
    <>
      <h2 className="mt-4">My vehicles</h2>
      {error && <Alert variant="danger">{error}</Alert>}

      <Card className="mb-3">
        <Card.Body>
          <Card.Title>Driver license</Card.Title>
          {licenseVerified ? (
            <Alert variant="success" className="mb-0">
              License verified
              {overview?.licenseName ? ` — ${overview.licenseName}` : ''}
              {overview?.licenseExpiry ? `, expires ${overview.licenseExpiry}` : ''}.{' '}
              {licenseNote}
            </Alert>
          ) : (
            <>
              <p className="mb-2">
                Before you can add a vehicle, Poolr checks your driver license with Stripe
                Identity. Only a driver license is accepted here; a passport or ID card proves
                who you are, not that you may drive. If your identity check already used a
                driver license, this step completes by itself.
              </p>
              {licenseNote && <Alert variant="info">{licenseNote}</Alert>}
              <Button onClick={startLicense} disabled={licenseBusy}>
                {licenseBusy ? 'Opening…' : 'Verify driver license'}
              </Button>
            </>
          )}
        </Card.Body>
      </Card>

      <ListGroup className="mb-3">
        {vehicles.length === 0 && <ListGroup.Item>No vehicles yet. Add one below.</ListGroup.Item>}
        {vehicles.map((v) => (
          <ListGroup.Item key={v.vehicle_id}>
            {v.year} {v.make} {v.model} ({v.car_type}, {v.seat_count} seats)
          </ListGroup.Item>
        ))}
      </ListGroup>
      {vehicles.some((v) => v.documents_exempt || v.documents_status === 'verified') && (
        <p>
          <Link to="/">Next: publish a route from Home →</Link>
        </p>
      )}

      {overview?.vehicles.map((vehicle) => {
        const form = docFormFor(vehicle.vehicle_id)
        const badgeStatus = deriveVehicleStatus({
          exempt: vehicle.documents_exempt,
          docs: vehicle.documents,
          today: todayIso(),
        })
        return (
          <Card key={vehicle.vehicle_id} className="mb-3">
            <Card.Body>
              <Card.Title>
                Documents — {vehicle.year} {vehicle.make} {vehicle.model}{' '}
                <Badge bg={statusVariant(badgeStatus)}>{badgeStatus}</Badge>
              </Card.Title>
              {vehicle.documents_exempt ? (
                <p className="text-muted">
                  This vehicle was added before document checks existed, so its documents count
                  as verified.
                </p>
              ) : (
                <>
                  <p className="mb-2">
                    This vehicle can be used for trips once one ownership document (registration
                    or rental agreement) and valid insurance pass their checks: the name on each
                    document must match your verified name, the VIN must match the vehicle, and
                    insurance must be unexpired. Type the values exactly as printed on the
                    document.
                  </p>
                  <Row className="g-2 align-items-end mb-3">
                    <Col md={8}>
                      <Form.Label className="small mb-0">Vehicle VIN</Form.Label>
                      <Form.Control
                        placeholder={vehicle.vin ?? 'e.g. 1HGCM82633A004352'}
                        disabled={savingVinId !== null}
                        value={vinDrafts[vehicle.vehicle_id] ?? ''}
                        onChange={(e) =>
                          setVinDrafts((prev) => ({ ...prev, [vehicle.vehicle_id]: e.target.value }))
                        }
                      />
                    </Col>
                    <Col md={4}>
                      <Button variant="outline-primary" disabled={savingVinId !== null} onClick={() => saveVin(vehicle)}>
                        Save VIN
                      </Button>
                    </Col>
                  </Row>
                  <ListGroup className="mb-3">
                    {vehicle.documents.length === 0 && (
                      <ListGroup.Item>No documents submitted yet.</ListGroup.Item>
                    )}
                    {vehicle.documents.map((doc) => (
                      <ListGroup.Item key={doc.doc_id}>
                        {docTypeLabel(doc.doc_type)} — <Badge bg={statusVariant(doc.check_status)}>{doc.check_status}</Badge>
                        {doc.expiry_date ? ` · expires ${doc.expiry_date}` : ''}
                        {doc.check_notes ? <div className="small text-muted">{doc.check_notes}</div> : null}
                      </ListGroup.Item>
                    ))}
                  </ListGroup>
                  <Form onSubmit={(e) => submitDoc(vehicle, e)}>
                    <Row className="g-2">
                      <Col md={4}>
                        <Form.Label className="small mb-0">Document type</Form.Label>
                        <Form.Select
                          disabled={form.busy}
                          value={form.docType}
                          onChange={(e) =>
                            patchDocForm(vehicle.vehicle_id, { docType: e.target.value as VehicleDocType })
                          }
                        >
                          <option value="registration">Registration (I own it)</option>
                          <option value="rental_agreement">Rental agreement (I rent it)</option>
                          <option value="insurance">Insurance</option>
                        </Form.Select>
                      </Col>
                      <Col md={4}>
                        <Form.Label className="small mb-0">Document file</Form.Label>
                        <Form.Control
                          key={form.fileKey}
                          type="file"
                          disabled={form.busy}
                          accept="image/*,.pdf"
                          onChange={(e) => onDocFile(vehicle.vehicle_id, (e.target as HTMLInputElement).files?.[0] ?? null)}
                        />
                      </Col>
                      <Col md={4}>
                        <Form.Label className="small mb-0">Name printed on the document</Form.Label>
                        <Form.Control
                          required
                          disabled={form.busy}
                          value={form.holderName}
                          onChange={(e) => patchDocForm(vehicle.vehicle_id, { holderName: e.target.value })}
                        />
                      </Col>
                      <Col md={4}>
                        <Form.Label className="small mb-0">VIN printed on the document</Form.Label>
                        <Form.Control
                          required
                          disabled={form.busy}
                          value={form.vin}
                          onChange={(e) => patchDocForm(vehicle.vehicle_id, { vin: e.target.value })}
                        />
                      </Col>
                      <Col md={4}>
                        <Form.Label className="small mb-0">
                          Expiry date {form.docType === 'insurance' ? '(required for insurance)' : '(if shown)'}
                        </Form.Label>
                        <Form.Control
                          type="date"
                          disabled={form.busy}
                          value={form.expiryDate}
                          onChange={(e) => patchDocForm(vehicle.vehicle_id, { expiryDate: e.target.value })}
                        />
                      </Col>
                    </Row>
                    {form.message && (
                      <Alert variant="info" className="mt-2 mb-0">
                        {form.message}
                      </Alert>
                    )}
                    <Button type="submit" className="mt-3" disabled={form.busy}>
                      {form.busy ? 'Checking…' : 'Submit document'}
                    </Button>
                  </Form>
                </>
              )}
            </Card.Body>
          </Card>
        )
      })}

      {licenseVerified ? (
        <Card>
          <Card.Body>
            <Card.Title>Add a vehicle</Card.Title>
            <Form onSubmit={add}>
              <Row className="g-2">
                <Col md={4}>
                  <Form.Control placeholder="Make (Toyota)" required disabled={addingVehicle || carApiBusy} value={make} onChange={(e) => { setMake(e.target.value); setCarApiVerified(false) }} />
                </Col>
                <Col md={4}>
                  <Form.Control placeholder="Model (Camry)" required disabled={addingVehicle || carApiBusy} value={model} onChange={(e) => { setModel(e.target.value); setCarApiVerified(false) }} />
                </Col>
                <Col md={4}>
                  <Form.Control type="number" min={1980} max={2100} required disabled={addingVehicle || carApiBusy} value={year} onChange={(e) => { setYear(Number(e.target.value)); setCarApiVerified(false) }} />
                </Col>
                <Col md={4}>
                  <Form.Label className="small mb-0">Seats (including driver)</Form.Label>
                  <Form.Control type="number" min={2} max={12} required disabled={addingVehicle} value={seatCount} onChange={(e) => setSeatCount(Number(e.target.value))} />
                </Col>
                <Col md={4}>
                  <Form.Label className="small mb-0">Type</Form.Label>
                  <Form.Select disabled={addingVehicle} value={carType} onChange={(e) => setCarType(e.target.value)}>
                    <option value="sedan">Sedan</option>
                    <option value="suv">SUV</option>
                    <option value="coupe">Coupe</option>
                    <option value="van">Van</option>
                  </Form.Select>
                </Col>
                <Col md={4}>
                  <Form.Label className="small mb-0">MPG (optional)</Form.Label>
                  <Form.Control type="number" step="0.1" min={1} disabled value={mpg} onChange={(e) => setMpg(e.target.value)} />
                </Col>
              </Row>
              {carApiMessage && (
                <Alert variant={carApiVerified ? 'success' : 'warning'} className="mt-3 mb-0">
                  {carApiMessage}
                </Alert>
              )}
              <div className="d-flex gap-2 mt-3">
                <Button type="button" variant="outline-primary" disabled={addingVehicle || carApiBusy} onClick={() => void lookupVehicle()}>
                  {carApiBusy ? 'Checking CarAPI…' : 'Check vehicle'}
                </Button>
                <Button type="submit" disabled={addingVehicle || carApiBusy || !carApiVerified}>
                  {addingVehicle ? 'Adding…' : 'Add vehicle'}
                </Button>
              </div>
              {!carApiVerified && (
                <Form.Text className="d-block mt-2">
                  Check the vehicle with CarAPI before adding it.
                </Form.Text>
              )}
            </Form>
          </Card.Body>
        </Card>
      ) : (
        <Alert variant="warning">
          Verify your driver license above to add a vehicle.
        </Alert>
      )}
    </>
  )
}
