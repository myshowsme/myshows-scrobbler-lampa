// Settings screen (Lampa.SettingsApi) + token validation.

import { DEFAULT_BASE_URL, DEFAULT_THRESHOLD, PLUGIN_ID, STORAGE } from './config'
import type { ConnectionStatus, ScrobbleClient, SettingsReader } from './types'

import { ICON } from './logo'

// Map the stored connection status to a short coloured label for the UI.
export function statusLabel(code: ConnectionStatus | string): string {
  switch (code) {
    case 'ok':
      return '<span style="color:#60ed9a">● Подключено</span>'
    case 'invalid':
      return '<span style="color:#dc2626">● Токен недействителен</span>'
    case 'error':
      return '<span style="color:#d97706">● Нет связи с MyShows</span>'
    default:
      return '<span style="color:#76767e">○ Не проверено</span>'
  }
}

export interface SettingsUiDeps {
  settings: SettingsReader
  client: ScrobbleClient
}

export function createSettingsUi(deps: SettingsUiDeps) {
  const { settings, client } = deps

  // Live handle to the settings "Состояние" row, captured in its onRender.
  // Lampa renders `type:'static'` params WITHOUT a data-name attribute, so we
  // keep the element itself and patch it in place rather than re-query the DOM.
  let tokenRow: any = null
  function refreshToken() {
    try {
      tokenRow
        ?.find('.settings-param__descr')
        .text(settings.token ? 'Токен задан' : 'Токен не задан')
    } catch {
      tokenRow = null
    }
  }
  let statusRow: any = null
  let diagnosticRow: any = null
  let diagnostic = ''
  function report(text: string) {
    diagnostic = text || 'Нет данных'
    try {
      diagnosticRow?.find('.settings-param__descr').text(diagnostic)
    } catch {
      // Some Lampa builds dispose the row when leaving settings.
      diagnosticRow = null
    }
  }

  function refreshStatusRow(code: ConnectionStatus | string): void {
    if (!statusRow) {
      return
    }
    try {
      statusRow.find('.settings-param__descr').css('opacity', 1).html(statusLabel(code))
    } catch {
      /* noop */
    }
  }

  // Validate the token via GET /check and update status.
  // notify=true also shows a toast (used from the token field onChange).
  let checkId = 0
  function checkToken(notify: boolean): void {
    refreshToken()
    const requestId = ++checkId
    const token = settings.token
    const url = settings.baseUrl
    const stale = () =>
      checkId !== requestId || token !== settings.token || url !== settings.baseUrl
    if (!settings.token) {
      settings.setStatus('')
      if (notify) {
        Lampa.Noty.show('MyShows: токен не задан')
      }
      return
    }
    if (notify) {
      Lampa.Noty.show('MyShows: проверяем…')
    }
    client.check().then(
      function () {
        if (stale()) {
          return
        }
        settings.setStatus('ok')
        if (notify) {
          Lampa.Noty.show('MyShows: токен работает ✓')
        }
      },
      function (err: any) {
        if (stale()) {
          return
        }
        const bad = err && (err.status === 401 || err.status === 403)
        settings.setStatus(bad ? 'invalid' : 'error')
        if (notify) {
          Lampa.Noty.show(
            'MyShows: ошибка — ' +
              (bad ? 'токен недействителен' : (err && err.message) || 'нет связи'),
          )
        }
      },
    )
  }

  function register(): void {
    Lampa.SettingsApi.addComponent({ component: PLUGIN_ID, name: 'MyShows', icon: ICON })

    Lampa.SettingsApi.addParam({
      component: PLUGIN_ID,
      param: { name: 'myshows_last_view', type: 'static' },
      field: { name: 'Последняя отправка', description: 'Нет данных' },
      onRender(item: any) {
        diagnosticRow = item
        report(diagnostic)
      },
    })
    // Connection status row (read-only). Reflects the last GET /check or
    // scrobble result; refreshed live via the Storage listener in start().
    Lampa.SettingsApi.addParam({
      component: PLUGIN_ID,
      param: { name: 'myshows_status_view', type: 'static' },
      field: { name: 'Состояние', description: statusLabel(Lampa.Storage.get(STORAGE.status, '')) },
      // Capture the rendered row and sync it to the current status every time
      // the settings screen opens (the description string above is only the
      // initial value captured at registration time).
      onRender: function (item: any) {
        statusRow = item
        refreshStatusRow(Lampa.Storage.get(STORAGE.status, ''))
      },
    })

    Lampa.SettingsApi.addParam({
      component: PLUGIN_ID,
      param: { name: STORAGE.enabled, type: 'trigger', default: true },
      field: { name: 'Скробблинг', description: 'Отправлять прогресс просмотра в MyShows' },
    })

    Lampa.SettingsApi.addParam({
      component: PLUGIN_ID,
      // Two Lampa input-param quirks:
      //  - `values: ''` is needed: Lampa stores values[name] = param.values and
      //    renders `typeof values[name] == 'string' ? ... : values[name][key]`.
      //    Without it values[name] is undefined and it crashes on "reading ''".
      //  - `placeholder` must be set: the template inserts `param.placeholder`
      //    verbatim, so omitting it renders the literal string "undefined".
      param: {
        name: STORAGE.token,
        type: 'input',
        default: '',
        values: '',
        placeholder: 'Вставьте токен из профиля MyShows',
      },
      field: {
        name: 'Токен MyShows',
        description: 'Bearer-токен из профиля MyShows (проверяется при вводе)',
      },
      onRender(item: any) {
        item.find('.settings-param__value').hide()
        tokenRow = item
        refreshToken()
      },
      // Auto-check the token whenever it changes.
      onChange: function () {
        checkToken(true)
      },
    })

    if (Lampa.ContentRows?.add && Lampa.Api?.sources?.tmdb?.get) {
      Lampa.SettingsApi.addParam({
        component: PLUGIN_ID,
        param: { name: STORAGE.continueRow, type: 'trigger', default: false },
        field: {
          name: 'Продолжить просмотр',
          description:
            'Показать ряд MyShows при следующей загрузке главного экрана. Карточки загружаются через TMDB в Lampa.',
        },
      })
    }

    Lampa.SettingsApi.addParam({
      component: PLUGIN_ID,
      param: {
        name: STORAGE.threshold,
        type: 'select',
        values: { 80: '80%', 90: '90%', 95: '95%' },
        default: String(DEFAULT_THRESHOLD),
      },
      field: { name: 'Порог «просмотрено»', description: 'С какого % засчитывать просмотр' },
    })

    Lampa.SettingsApi.addParam({
      component: PLUGIN_ID,
      param: { name: STORAGE.notify, type: 'trigger', default: false },
      field: {
        name: 'Уведомления об ошибках',
        description: 'Показывать ошибки скробблинга на экране',
      },
    })

    Lampa.SettingsApi.addParam({
      component: PLUGIN_ID,
      param: {
        name: STORAGE.baseUrl,
        type: 'input',
        default: DEFAULT_BASE_URL,
        values: '',
        placeholder: DEFAULT_BASE_URL,
      },
      field: { name: 'Адрес API', description: 'Базовый URL scrobble API (для тестов/self-host)' },
      onChange: () => checkToken(true),
    })
  }

  return { report, register, checkToken, refreshStatusRow }
}
