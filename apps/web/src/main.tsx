import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { App } from './App.tsx'
import '../../../Design/zhizhi-tokens.css'
import './tailwind.css'
import './meadow.css'
import './meadow-controls.css'

const container = document.getElementById('root')
if (!container) {
  throw new Error('Root mount element #root not found')
}

createRoot(container).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
