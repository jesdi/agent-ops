import type { Page } from '@playwright/test'

/** A colour as sRGB numbers, whichever way the browser writes it. */
export const rgb = (page: Page, colour: string) => page.evaluate((value) => {
  const context = document.createElement('canvas').getContext('2d')!
  context.fillStyle = value
  context.fillRect(0, 0, 1, 1)
  return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3)
}, colour)

const luminance = (colour: number[]) => {
  const [r, g, b] = colour.map((c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

/** The contrast ratio of two colours, as WCAG defines it. */
export const contrast = (a: number[], b: number[]) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light! + 0.05) / (dark! + 0.05)
}
