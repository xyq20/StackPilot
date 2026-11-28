import { useEffect, useState } from 'react'

export function useWorkspaceEvents(url: string | undefined, refresh: () => Promise<void>) {
  const [connected, setConnected] = useState(false)
  useEffect(() => {
    if (!url || !('EventSource' in window)) return
    let active = true, pending = false, busy = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function update() {
      timer = undefined
      if (!active || document.hidden) return
      pending = false
      busy = true
      try {
        await refresh()
      } finally {
        busy = false
        if (active && pending) queue()
      }
    }
    function queue() {
      pending = true
      if (!timer && !busy && !document.hidden) timer = setTimeout(update, 180)
    }
    const source = new EventSource(url)
    source.onmessage = () => {
      setConnected(true)
      queue()
    }
    source.onerror = () => setConnected(false)
    const visible = () => {
      if (!document.hidden) queue()
    }
    document.addEventListener('visibilitychange', visible)
    return () => {
      active = false
      source.close()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
      setConnected(false)
    }
  }, [url, refresh])
  return connected
}
