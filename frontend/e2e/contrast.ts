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

/** What was measured against what is behind it: a ratio, or why there is none. Text needs 4.5; everything else needs 3. */
export type Measure = { kind: 'text' | 'edge' | 'icon' | 'ring' | 'radio'; what: string; ratio: number; problem?: string }

/** The measures that are too low, and whatever could not be measured. */
export const faint = (measures: Measure[]) => measures
  .filter(({ kind, ratio, problem }) => problem !== undefined || !(ratio >= (kind === 'text' ? 4.5 : 3)))
  .map(({ kind, what, ratio, problem }) => `${kind} "${what}": ${problem ?? ratio.toFixed(2)}`)

type Read = Omit<Measure, 'ratio'> & { colours?: [number[], number[]] }

/** Measures all the text a person can see, disabled or not, the edge of each control, each icon, and the focus ring of all
 *  that can have focus. `marks` selects the other borders that are needed. Each is scrolled into view, and its colours are
 *  worked out as they are painted: through each layer behind it, and each opacity. It then takes in what the page
 *  really has at that point, so anything else there is a problem, and so is all that is not a plain colour. */
export async function measure(page: Page, marks = 'none'): Promise<Measure[]> {
  await page.mouse.move(0, 0)
  await page.keyboard.press('Shift')   // so focus from a script shows its ring
  const read = await page.evaluate((marks) => {
    type Colour = number[]   // red, green, blue and alpha
    type Point = [number, number]
    const context = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!
    const parse = (value: string): Colour => {
      const [first, second] = ['#000', '#fff'].map((unless) => {   // a colour it can't read leaves the one before
        context.clearRect(0, 0, 1, 1)
        context.fillStyle = unless
        context.fillStyle = value
        context.fillRect(0, 0, 1, 1)
        return [...context.getImageData(0, 0, 1, 1).data]
      })
      if (String(first) !== String(second)) throw new Error(`can't read the colour ${value}`)
      return [...first!.slice(0, 3), first![3]! / 255]
    }
    const read = new Map<string, Colour>()
    const colour = (value: string) => read.get(value) ?? read.set(value, parse(value)).get(value)!
    const mix = (below: Colour, above: Colour, part: number) => [0, 1, 2].map((i) => below[i]! + (above[i]! - below[i]!) * part)
    const over = (above: Colour, below: Colour) => mix(below, above, above[3] ?? 1)
    const backOf = (el: Element) => colour(getComputedStyle(el).backgroundColor)
    const paints = (el: Element) => backOf(el)[3]! > 0 || getComputedStyle(el).backgroundImage !== 'none' || el.matches('img, video, canvas, iframe')
    const has = (el: Element, [x, y]: Point) => [...el.getClientRects()]
      .some((r) => x >= r.left - 0.5 && x <= r.right + 0.5 && y >= r.top - 0.5 && y <= r.bottom + 0.5)

    /** An element after its ancestors, outermost first, up to the page. */
    const chainOf = (el: Element | null): Element[] => (el && el !== document.documentElement ? [...chainOf(el.parentElement), el] : [])
    const plain = (el: Element, isBack: boolean) => {
      const style = getComputedStyle(el)
      const shadows = style.boxShadow.split(/,(?![^(]*\))/).filter((shadow) => shadow.includes('inset') && /(?:[2-9]|\d\d)(?:\.\d+)?px/.test(shadow))
      if (isBack && style.backgroundImage !== 'none') throw new Error('an image is behind it')
      if (isBack && shadows.length > 0) throw new Error('a shadow is behind it')
      if ([style.filter, style.backdropFilter, style.maskImage].some((value) => value && value !== 'none') || style.mixBlendMode !== 'normal') throw new Error('it has an effect')
      if (['::before', '::after'].some((part) => !['none', 'normal'].includes(getComputedStyle(el, part).content))) throw new Error('generated content is there')
    }
    /** The colour that shows at `at` in the last of `chain`: `ink`, if it has one, over each background, through each opacity. */
    const shownAt = (chain: Element[], at: Point, ink: Colour | null) => {
      const page = [document.documentElement, document.body].find((el) => backOf(el)[3]! > 0)
      if (!page || backOf(page)[3] !== 1) throw new Error('the page has no colour')
      ;[document.documentElement, ...chain].forEach((el) => plain(el, el.contains(chain.at(-1)!) && has(el, at) && !(el === chain.at(-1) && ink?.[3] === 1)))
      const paint = (i: number, below: Colour): Colour => {
        const el = chain[i]!
        const own = has(el, at) ? over(backOf(el), below) : below
        const above = i + 1 < chain.length ? paint(i + 1, own) : over(ink ?? [0, 0, 0, 0], own)
        return mix(below, above, Number(getComputedStyle(el).opacity))
      }
      return paint(0, backOf(page))
    }

    /** What the page has at `at`: why it isn't `el` on only its own ancestors, or null. */
    const wrongAt = (el: Element, at: Point) => {
      const stack = document.elementsFromPoint(...at)
      if (!stack.includes(el)) return 'it is not on screen'
      for (const there of stack.slice(0, stack.indexOf(el))) {
        if (paints(there)) return 'something covers it'
      }
      for (const there of stack.slice(stack.indexOf(el))) {
        if (!there.contains(el) && paints(there)) return 'something else is behind it'
        if (backOf(there)[3] === 1) return null
      }
      return null
    }
    /** Scrolls until `el` is what shows at the point `find` gives, which is then that point. */
    const pointOn = (el: Element, find: () => Point) => {
      let wrong: string | null = null
      const reach = (block: ScrollLogicalPosition) => () => el.scrollIntoView({ block, inline: 'nearest', behavior: 'instant' })
      for (const scroll of [reach('center'), reach('start'), reach('end'), () => scrollBy(0, find()[1] - innerHeight / 2)]) {
        scroll()
        wrong = wrongAt(el, find())
        if (!wrong) return find()
      }
      throw new Error(wrong!)
    }

    const found: Read[] = []
    const add = (kind: Read['kind'], el: Element, colours: () => [number[], number[]]) => {
      const name = (el as HTMLElement).innerText || el.getAttribute('aria-label') || el.closest('[aria-label], a, button, p, li, div')?.textContent || ''
      const what = `${el.tagName.toLowerCase()} ${name.trim().replace(/\s+/g, ' ').slice(0, 40)}`
      try {
        found.push({ kind, what, colours: colours() })
      } catch (e) {
        found.push({ kind, what, problem: (e as Error).message })
      }
    }
    const isShown = (el: Element) => el.checkVisibility({ visibilityProperty: true }) && !el.closest('.sr-only')
    const all = (selector: string) => [...document.body.querySelectorAll(selector)].filter(isShown)

    const addText = (el: Element, find: () => Point) => add('text', el, () => {
      const at = pointOn(el, find)
      return [shownAt(chainOf(el), at, colour(getComputedStyle(el).webkitTextFillColor)), shownAt(chainOf(el), at, null)]
    })
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (texts.nextNode()) {
      const node = texts.currentNode
      const el = node.parentElement!
      if (!node.nodeValue!.trim() || el.matches('script, style, noscript, textarea') || !isShown(el)) continue
      addText(el, () => {
        const range = document.createRange()
        range.selectNodeContents(node)
        const line = [...range.getClientRects()].find((r) => r.width > 0 && r.height > 0)
        if (!line) throw new Error('it has no box')
        return [line.left + Math.min(2, line.width / 2), line.top + line.height / 2]
      })
    }
    for (const el of all('textarea, input, select')) {
      if (el.matches('input[type="radio"]')) continue   // the browser paints it, so its pixels are read
      addText(el, () => {
        if (!el.matches('textarea') || (el as HTMLTextAreaElement).placeholder) throw new Error('its own look is not measured')
        const { left, top } = el.getBoundingClientRect()
        return [left + 10, top + 10]
      })
    }

    const SIDES = ['Top', 'Right', 'Bottom', 'Left'] as const
    for (const el of all(`button, a, label, summary, textarea, [role="button"], ${marks}`)) {
      const style = getComputedStyle(el)
      const sides = SIDES.filter((side) => style[`border${side}Style`] !== 'none' && parseFloat(style[`border${side}Width`]) > 0)
      if (sides.length === 0 && !paints(el) && (el.textContent!.trim() || el.querySelector('svg'))) continue   // its text or icon is all it has
      for (const side of sides.length > 0 ? sides : SIDES.slice(0, 1)) {
        add('edge', el, () => {
          const at = pointOn(el, () => {
            const { left, right, top, bottom } = el.getBoundingClientRect()
            return ({ Top: [(left + right) / 2, top + 0.5], Bottom: [(left + right) / 2, bottom - 0.5],
              Left: [left + 0.5, (top + bottom) / 2], Right: [right - 0.5, (top + bottom) / 2] } satisfies Record<typeof side, Point>)[side]
          })
          const edge = sides.length > 0 ? colour(style[`border${side}Color`]) : null
          return [shownAt(chainOf(el), at, edge), shownAt(chainOf(el.parentElement), at, null)]
        })
      }
    }

    for (const svg of all('svg')) {
      for (const shape of svg.querySelectorAll('*')) {
        for (const ink of [getComputedStyle(shape).stroke, getComputedStyle(shape).fill].filter((value) => value !== 'none')) {
          add('icon', svg, () => {
            if ([shape, svg].some((el) => getComputedStyle(el).opacity !== '1')) throw new Error('part of it can be seen through')
            const at = pointOn(svg, () => {
              const { left, top, width, height } = svg.getBoundingClientRect()
              return [left + width / 2, top + height / 2]
            })
            return [shownAt(chainOf(svg), at, colour(ink)), shownAt(chainOf(svg), at, null)]
          })
        }
      }
    }

    for (const el of all('button, a[href], textarea, input, summary, select, [tabindex="0"]')) {
      if (el.matches(':disabled')) continue   // it can't have focus
      add('ring', el, () => {
        (el as HTMLElement).focus()
        const { outlineColor, outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(el)
        if (!el.matches(':focus-visible') || outlineStyle !== 'solid' || parseFloat(outlineWidth) < 2) throw new Error('it has no focus ring')
        const { left, width, top } = el.getBoundingClientRect()
        const at: Point = [left + width / 2, top - parseFloat(outlineOffset) - 1]
        const behind = shownAt(chainOf(el.parentElement), at, null)
        return [over(colour(outlineColor), behind), behind]
      })
    }
    (document.activeElement as HTMLElement).blur()
    scrollTo(0, 0)
    return found
  }, marks)
  return [
    ...read.map(({ colours, ...found }) => ({ ...found, ratio: colours ? contrast(...colours) : NaN })),
    ...await measureRadios(page),
  ]
}

/** The browser draws a radio, so its pixels are read: its ring in a selected one and in one that isn't, and the first one's dot. */
async function measureRadios(page: Page): Promise<Measure[]> {
  const measures: Measure[] = []
  for (const [what, radio] of [['selected', page.locator('input[type="radio"]:checked')], ['not selected', page.locator('input[type="radio"]:not(:checked)')]] as const) {
    if (await radio.count() === 0) continue
    const png = (await radio.first().screenshot()).toString('base64')
    const { corner, row } = await page.evaluate(async (png) => {
      const image = new Image()
      image.src = `data:image/png;base64,${png}`
      await image.decode()
      const { width, height } = image
      const context = Object.assign(document.createElement('canvas'), { width, height }).getContext('2d')!
      context.drawImage(image, 0, 0)
      const pixel = (x: number, y: number) => [...context.getImageData(x, y, 1, 1).data].slice(0, 3)
      return { corner: pixel(0, 0), row: Array.from({ length: width }, (_, x) => pixel(x, Math.floor(height / 2))) }
    }, png)
    const ring = row.slice(0, Math.ceil(row.length / 4)).map((pixel) => contrast(pixel, corner))
    measures.push({ kind: 'radio', what: `${what}: ring`, ratio: Math.max(...ring) })
    if (what === 'selected') measures.push({ kind: 'radio', what: `${what}: dot`, ratio: contrast(row[Math.floor(row.length / 2)]!, corner) })
  }
  return measures
}
