import { useEffect, useId, useRef, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { NavLink } from 'react-router'

export type IconName = 'home' | 'sources' | 'wiki' | 'map' | 'search' | 'plus' | 'close' | 'chat' | 'video' | 'file' | 'link' | 'arrow' | 'settings' | 'review'

const iconPaths: Record<IconName, ReactNode> = {
  home: <><path d="m3 10 9-7 9 7v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 21v-7h6v7"/></>,
  sources: <><path d="M4 4h16l2 12v4H2v-4z"/><path d="M2 16h6l2 2h4l2-2h6"/></>,
  wiki: <><path d="M12 5C9 3 5 3 2 4v15c3-1 7-1 10 1 3-2 7-2 10-1V4c-3-1-7-1-10 1Z"/><path d="M12 5v15"/></>,
  map: <><circle cx="12" cy="5" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/><path d="m6 16 5-9m2 0 5 9m-11 2h10"/></>,
  search: <><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></>,
  plus: <path d="M12 5v14M5 12h14"/>,
  close: <path d="m6 6 12 12M18 6 6 18"/>,
  chat: <path d="M4 5h16v12H9l-5 4z"/>,
  video: <><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/></>,
  file: <><path d="M13 3H5v18h14V9z"/><path d="M13 3v6h6M8 13h8m-8 4h6"/></>,
  link: <><path d="m10 13 4-4m-6 7-1 1a3 3 0 0 1-4-4l4-4a3 3 0 0 1 4 0m2 6a3 3 0 0 0 4 0l4-4a3 3 0 0 0-4-4l-1 1"/></>,
  arrow: <path d="M4 12h15m-6-6 6 6-6 6"/>,
  review: <><path d="M3 5v6h6M3 11a9 9 0 1 1 1 6"/><path d="M12 7v5l3 2"/></>,
  settings: <><circle cx="12" cy="12" r="3"/><path d="M4 8h2l1-2V4h3l1 2h2l1-2h3v2l1 2h2v3l-2 1v2l2 1v3h-2l-1 2h-3l-1-2h-2l-1 2H7l-1-2H4v-3l2-1v-2l-2-1z"/></>,
}

export function Icon({ name }: { readonly name: IconName }): ReactElement {
  return <svg aria-hidden="true" className="zz-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">{iconPaths[name]}</svg>
}

export function GlassPanel({ className = '', ...props }: ComponentProps<'section'>): ReactElement {
  return <section className={`zz-card-glass zz-panel ${className}`} {...props} />
}

export function PillButton({ variant = 'primary', className = '', type = 'button', loadingLabel, disabled, children, ...props }: ComponentProps<'button'> & {
  readonly variant?: 'primary' | 'accent' | 'ghost'
  readonly loadingLabel?: string | undefined
}): ReactElement {
  return <button {...props} disabled={disabled || Boolean(loadingLabel)} aria-busy={Boolean(loadingLabel)} type={type} className={`zz-pill zz-pill--${variant} ${className}`}>{loadingLabel ?? children}</button>
}

export function NavPill({ to, label, icon }: { readonly to: string; readonly label: string; readonly icon: IconName }): ReactElement {
  return <NavLink className="zz-nav-pill" to={to} end={to === '/'}><Icon name={icon} /><span>{label}</span></NavLink>
}

export function SegmentTab<T extends string>({ items, active, onChange, label, children }: {
  readonly items: ReadonlyArray<{ readonly id: T; readonly label: string }>
  readonly active: T
  readonly onChange: (id: T) => void
  readonly label: string
  readonly children: ReactNode
}): ReactElement {
  const baseId = useId()
  return <>
    <div className="zz-segments" role="tablist" aria-label={label} onKeyDown={(event) => {
      const index = items.findIndex(item => item.id === active)
      const next = event.key === 'ArrowLeft' ? (index + items.length - 1) % items.length
        : event.key === 'ArrowRight' ? (index + 1) % items.length
          : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : -1
      const target = items[next]
      if (!target) return
      event.preventDefault()
      onChange(target.id)
      document.getElementById(`${baseId}-${target.id}`)?.focus()
    }}>
      {items.map(item => <button key={item.id} type="button" className="zz-segment" role="tab" id={`${baseId}-${item.id}`}
        aria-selected={active === item.id} aria-controls={`${baseId}-panel`} tabIndex={active === item.id ? 0 : -1} onClick={() => onChange(item.id)}>{item.label}</button>)}
    </div>
    <div role="tabpanel" tabIndex={0} className="zz-tab-panel" id={`${baseId}-panel`} aria-labelledby={`${baseId}-${active}`}>{children}</div>
  </>
}

export function TextButton({ className = '', type = 'button', ...props }: ComponentProps<'button'>): ReactElement {
  return <button type={type} className={`zz-text-button ${className}`} {...props} />
}

export type TagStatus = 'review' | 'learning' | 'learned' | 'neutral' | 'error'

export function StatusTag({ status, children }: { readonly status: TagStatus; readonly children: ReactNode }): ReactElement {
  return <span className={`zz-tag zz-tag--${status}`}>{children}</span>
}

export function TextField({ label, description, error, className = '', ...props }: ComponentProps<'input'> & {
  readonly label: string
  readonly description?: string | undefined
  readonly error?: string | undefined
}): ReactElement {
  const id = useId()
  const hintId = `${id}-hint`
  return <label className="zz-field" htmlFor={id}>
    <span>{label}</span>
    <input {...props} className={`zz-field-control ${className}`} id={id} aria-invalid={Boolean(error)} aria-describedby={error || description ? hintId : undefined} />
    {(error || description) && <small id={hintId} className={error ? 'zz-field-error' : 'zz-muted'}>{error ?? description}</small>}
  </label>
}

export function RoundIconButton({ icon, label, tone = 'light', className = '', ...props }: ComponentProps<'button'> & {
  readonly icon: IconName
  readonly label: string
  readonly tone?: 'light' | 'dark'
}): ReactElement {
  return <button type="button" className={`zz-icon-button zz-icon-button--${tone} ${className}`} aria-label={label} title={label} {...props}><Icon name={icon} /></button>
}

export function Feedback({ tone = 'info', title, children }: {
  readonly tone?: 'info' | 'success' | 'attention' | 'error'
  readonly title?: string
  readonly children?: ReactNode
}): ReactElement {
  return <div role={tone === 'error' ? 'alert' : undefined} className={`zz-feedback zz-feedback--${tone}`}>
    {title && <strong>{title}</strong>}
    {children && <div>{children}</div>}
  </div>
}

export function Dialog({ open, onClose, title, children, drawer = false }: {
  readonly open: boolean
  readonly onClose: () => void
  readonly title: string
  readonly children: ReactNode
  readonly drawer?: boolean
}): ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  useEffect(() => {
    const dialog = dialogRef.current
    if (!open || !dialog) return
    const trigger = document.activeElement
    dialog.showModal()
    return () => {
      dialog.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus()
    }
  }, [open])

  return <dialog ref={dialogRef} className={`zz-dialog ${drawer ? 'zz-dialog--drawer' : ''}`} aria-labelledby={titleId} onCancel={(event) => {
    event.preventDefault()
    onClose()
  }}>
    {open && <>
      <div className="zz-dialog-heading"><h2 id={titleId}>{title}</h2><RoundIconButton icon="close" label="关闭" onClick={onClose} /></div>
      {children}
    </>}
  </dialog>
}

export function PageJump({ current, total, jump }: {
  readonly current: number
  readonly total: number
  readonly jump: (page: number) => void
}) {
  if (total <= 80) return <label className="page-jump">跳至
    <select aria-label="跳转到页码" value={current} onChange={event => jump(Number(event.target.value))}>
      {Array.from({ length: total }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} / {total}</option>)}
    </select>
  </label>
  return <form className="page-jump" onSubmit={(event) => {
    event.preventDefault()
    jump(Number(new FormData(event.currentTarget).get('page')))
  }}>
    <input key={current} type="number" aria-label="输入页码" name="page" inputMode="numeric" min={1} max={total} required defaultValue={current}/>
    / {total}<button type="submit" className="btn compact">跳转</button>
  </form>
}

export function Toast({ message, dismiss }: { readonly message: ReactNode; readonly dismiss: () => void }): ReactElement {
  useEffect(() => {
    const timeout = window.setTimeout(dismiss, 3000)
    return () => window.clearTimeout(timeout)
  }, [dismiss, message])
  return <div role="status" className="zz-toast">{message}</div>
}
