import '@testing-library/jest-dom/vitest'
import { afterAll, afterEach, beforeAll } from 'vitest'
import { server } from './msw-server'
import { resetViewport } from './viewport'

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => {
  server.resetHandlers()
  resetViewport()
  localStorage.clear()   // an exam draft one test saves must not be restored in the next
})
afterAll(() => server.close())
