import { afterEach, expect, it, vi } from 'vitest'
import { STORAGE } from './config'
import { syncProfileToBase } from './profiles'
import { settings } from './settings'

afterEach(() => vi.unstubAllGlobals())

it.each(['50', '60', 70, '80', '90', '95'])('migrates only the active threshold %s', (value) => {
  const key = STORAGE.threshold + '_profile_1'
  const other = STORAGE.threshold + '_profile_2'
  const values: Record<string, unknown> = { [key]: value, [other]: '60' }
  vi.stubGlobal('Lampa', {
    Account: { Permit: { account: { profile: { id: 1 } } } },
    Storage: {
      get: (name: string, fallback: unknown) => values[name] ?? fallback,
      set: (name: string, input: unknown) => {
        values[name] = input
      },
    },
  })
  syncProfileToBase()
  expect(settings.threshold).toBe(Math.max(80, Number(value)))
  expect(Number(values[key])).toBe(settings.threshold)
  expect(values[other]).toBe('60')
})
