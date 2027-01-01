/** Sync leaves 'running' on a row whose request is in review, paused or ended; gateState tells them apart. */
export const isRunning = (r: { state: string; gateState: string | null }) => r.state === 'running' && (r.gateState ?? 'running') === 'running'
