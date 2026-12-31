// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it, vi } from 'vitest'
import { WienerLinienMonitorRealtimeClient } from './monitor-realtime-client.js'

vi.mock('../../platform/http/safe-http-client.js', () => ({
  safeFetchWithOutcome: vi.fn(),
}))
const { safeFetchWithOutcome } = await import('../../platform/http/safe-http-client.js')

const client = new WienerLinienMonitorRealtimeClient({
  baseUrl: 'https://realtime.example/monitor',
  connectTimeoutMs: 1000,
  totalTimeoutMs: 1000,
  maxBytes: 1024,
})

function respond(body: string) {
  vi.mocked(safeFetchWithOutcome).mockResolvedValue({
    ok: true,
    result: { body: Buffer.from(body), finalUrl: 'https://realtime.example/monitor', status: 200 },
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('WienerLinienMonitorRealtimeClient', () => {
  it('logs reason and status when the request itself fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(safeFetchWithOutcome).mockResolvedValue({
      ok: false,
      reason: 'http_status',
      status: 400,
    })
    expect(await client.fetchDepartures([4610, 4615])).toBeNull()
    expect(log).toHaveBeenCalledWith('WL monitor request failed:', {
      rbls: [4610, 4615],
      reason: 'http_status',
      status: 400,
    })
  })

  it('logs WL message code when the answer has an unexpected structure', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    respond(JSON.stringify({ message: { value: 'Rbl nicht vorhanden', messageCode: 312 } }))
    expect(await client.fetchDepartures([4610])).toBeNull()
    expect(log).toHaveBeenCalledWith('WL monitor response has an unexpected structure:', {
      rbls: [4610],
      message: { value: 'Rbl nicht vorhanden', messageCode: 312 },
    })
  })

  it('logs a non-JSON answer', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    respond('<html>Wartung</html>')
    expect(await client.fetchDepartures([4610])).toBeNull()
    expect(log).toHaveBeenCalledWith('WL monitor response is not JSON:', { rbls: [4610] })
  })

  it('does not log a valid answer', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    respond(JSON.stringify({ data: { monitors: [] }, message: { value: 'OK', messageCode: 1 } }))
    expect(await client.fetchDepartures([4610])).toEqual([])
    expect(log).not.toHaveBeenCalled()
  })
})
