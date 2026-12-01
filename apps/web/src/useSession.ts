import { useState } from 'react'
import { parseAuthSession, type AuthSession } from '@zhizhi/client-core'

const storageKey = 'zhizhi_web_auth_session_v1'

function loadSession(): AuthSession | null {
  try {
    const current = window.localStorage.getItem(storageKey)
    return current ? parseAuthSession(JSON.parse(current)) : null
  } catch {
    return null
  }
}

export function useSession(): readonly [AuthSession | null, (next: AuthSession | null) => void] {
  const [session, setSession] = useState(loadSession)
  function update(next: AuthSession | null): void {
    setSession(next)
    try {
      if (next) window.localStorage.setItem(storageKey, JSON.stringify(next))
      else window.localStorage.removeItem(storageKey)
    } catch {
      // A restricted storage context can still use the session in memory.
      return
    }
  }
  return [session, update]
}
