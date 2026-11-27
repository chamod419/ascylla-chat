import { useEffect, useState } from 'react'

const refreshMs = 5000

export default function useReadReceipts(
  roomKey: string,
  enabled: boolean,
  onSessionEnded: () => void,
) {
  const [cursors, setCursors] = useState<string[]>([])

  useEffect(() => {
    if (!enabled || roomKey === 'general') return

    const controller = new AbortController()
    let loading = false

    async function refresh() {
      if (document.hidden || loading || controller.signal.aborted) return
      loading = true
      try {
        const query = new URLSearchParams({ roomKey })
        const response = await fetch('/api/unread/receipts?' + query.toString(), {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        })
        if (controller.signal.aborted) return
        if (response.status === 401) {
          onSessionEnded()
          return
        }
        if (response.status === 404) {
          setCursors([])
          return
        }
        if (!response.ok) return
        const data: { cursors: string[] } = await response.json()
        if (!controller.signal.aborted) {
          setCursors((current) => current.length === data.cursors.length &&
            current.every((cursor, index) => cursor === data.cursors[index]) ? current : data.cursors)
        }
      } catch {
        // A later refresh will retry while the live conversation is visible.
      } finally {
        loading = false
      }
    }

    void refresh()
    const timer = window.setInterval(refresh, refreshMs)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [roomKey, enabled, onSessionEnded])

  return cursors
}