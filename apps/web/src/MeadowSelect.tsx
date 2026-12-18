import { Children, isValidElement, useRef, useState, type ReactNode } from 'react'
import * as Select from '@radix-ui/react-select'

interface SelectProps {
  'aria-label': string
  title?: string | undefined
  className?: string
  iconOnly?: boolean
  displayValue?: string
  disabled?: boolean | undefined
  value: string | number | undefined
  children: ReactNode
  onChange: (event: { target: { value: string }, currentTarget: { value: string } }) => void
}

interface Choice {
  value: string | number
  disabled?: boolean
  children: ReactNode
}

export function MeadowSelect({
  children, value, disabled = false, title, className = '', iconOnly, displayValue, onChange, ...label
}: SelectProps) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [container, setContainer] = useState<HTMLDialogElement | null>(null)
  // Radix reserves the empty string for clearing. Empty filter values are valid choices here.
  const key = (item: Choice['value']) => ':' + item
  return <Select.Root disabled={disabled} value={key(value ?? '')} onValueChange={(choice) => {
    const target = { value: choice.slice(1) }
    onChange({ target, currentTarget: target })
  }} onOpenChange={(open) => {
    // A native modal places the rest of the document outside the interactive layer.
    if (open) setContainer(trigger.current?.closest('dialog') ?? null)
  }}>
    <Select.Trigger {...label} ref={trigger} className={`meadow-select ${className}`}
      data-icon-only={iconOnly || undefined} title={title}>
      <Select.Value>{displayValue}</Select.Value>
      <Select.Icon asChild>
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={iconOnly ? 'M3 5h14M3 10h10M3 15h5' : 'm5 8 5 5 5-5'}/>
        </svg>
      </Select.Icon>
    </Select.Trigger>
    <Select.Portal container={container}>
      <Select.Content position="popper" sideOffset={6} collisionPadding={12}
        aria-label={label['aria-label']} className="meadow-menu">
        <Select.Viewport>
          {Children.map(children, (item) => {
            if (!isValidElement<Choice>(item) || item.type !== 'option') return null
            return <Select.Item value={key(item.props.value)} disabled={item.props.disabled ?? false} className="meadow-option">
              <Select.ItemText>{item.props.children}</Select.ItemText>
              <Select.ItemIndicator>
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2"
                  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 10 5 5 9-10"/></svg>
              </Select.ItemIndicator>
            </Select.Item>
          })}
        </Select.Viewport>
      </Select.Content>
    </Select.Portal>
  </Select.Root>
}
