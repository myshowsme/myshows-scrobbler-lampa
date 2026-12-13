import { afterEach, expect, it, vi } from 'vitest'
import { STORAGE } from './config'
import { syncProfileToBase } from './profiles'
import { settings } from './settings'

afterEach(() => vi.unstubAllGlobals())

it('clears the last profile mirror on sign-out and restores separate guest settings', async () => {
  const values: Record<string, unknown> = {
    myshows_token_profile_1: 'private',
    myshows_token: 'private',
    myshows_continue_row: 'true',
  }
  vi.stubGlobal('window', {
    localStorage: {
      length: 3,
      key: (i: number) => Object.keys(values)[i],
      getItem: (key: string) => values[key] ?? null,
    },
  })
  vi.stubGlobal('Lampa', {
    Noty: { show: vi.fn() },
    Storage: {
      get: (key: string, fallback: unknown) => values[key] ?? fallback,
      set: (key: string, value: unknown) => {
        values[key] = value
      },
    },
  })
  syncProfileToBase()
  syncProfileToBase()
  vi.resetModules()
  const restarted = await import('./profiles')
  restarted.syncProfileToBase()
  expect(Lampa.Noty.show).toHaveBeenCalledOnce()
  expect(settings.token).toBe('')
  expect(values.myshows_continue_row).toBe('false')
  const account: { profile?: { id: number } } = { profile: { id: 1 } }
  Object.assign(Lampa, { Account: { Permit: { account } } })
  restarted.syncProfileToBase()
  expect(settings.token).toBe('private')
  expect(Lampa.Noty.show).toHaveBeenCalledOnce()
  delete account.profile
  restarted.syncProfileToBase()
  restarted.syncProfileToBase()
  expect(Lampa.Noty.show).toHaveBeenCalledTimes(2)
  expect(settings.token).toBe('')
  values.myshows_token_guest = 'guest'
  syncProfileToBase()
  expect(settings.token).toBe('guest')
})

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
