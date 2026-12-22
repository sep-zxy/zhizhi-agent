import { getCurrentWindow } from '@tauri-apps/api/window'
import { createRoot } from 'react-dom/client'
import { Desk } from './Desk.tsx'
import { DropTarget } from './DropTarget.tsx'
import './style.css'

// Ignore drops outside an explicit capture area instead of navigating to a file or URL.
window.addEventListener('dragover', event => event.preventDefault())
window.addEventListener('drop', event => event.preventDefault())

const root = document.getElementById('root')
if (!root) throw new Error('Missing desktop root')
const floating = getCurrentWindow().label === 'capture'
document.body.classList.toggle('floating-window', floating)
createRoot(root).render(floating ? <DropTarget floating /> : <Desk />)
