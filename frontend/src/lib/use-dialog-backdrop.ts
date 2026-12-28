import { useRef } from 'react'
import type { MouseEvent, PointerEvent } from 'react'

function onBackdrop(event: MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false
  const rect = event.currentTarget.getBoundingClientRect()
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
}

export function useDialogBackdrop(onClose: () => void) {
  const startedOnBackdrop = useRef(false)
  return {
    onPointerDown(event: PointerEvent<HTMLDialogElement>) {
      startedOnBackdrop.current = onBackdrop(event)
    },
    onClick(event: MouseEvent<HTMLDialogElement>) {
      if (startedOnBackdrop.current && onBackdrop(event)) onClose()
    },
  }
}
