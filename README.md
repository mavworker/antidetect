# AntiDetect Studio

Антидетект-браузер на базе установленного Chromium (Chrome / Edge / Brave / Chromium).
Каждый профиль — это отдельный `--user-data-dir` (свои cookies, кэш, история, localStorage),
свой прокси-туннель и свой воспроизводимый набор отпечатков.

```
┌────────────┐   CDP over WebSocket    ┌──────────────────────┐
│  launcher  │◄───────────────────────►│  chrome.exe          │
│  (node)    │   Page/Emulation/Target │  --user-data-dir=... │
└─────┬──────┘                         └──────────┬───────────┘
      │                                           │
      │ 1. probe real machine                     │ 3. injection at document_start
      │ 2. materialize profile -> config          │    (main world, every frame)
      │ 4. Emulation.setUserAgentOverride         │
      │    setTimezoneOverride / setLocaleOverride│
      │                                           ▼
      │                                    ┌──────────────┐
      └──────► HTTP CONNECT / abs-URI ────►│ proxy bridge │──► socks5 / http upstream
               (127.0.0.1, no auth)        └──────────────┘    (auth, remote DNS)
```

Требуется только **Node.js 20+** и уже установленный Chrome/Edge. Зависимостей нет вообще:
CDP-клиент, WebSocket и прокси-бридж написаны здесь же, `node_modules` отсутствует как класс.

---

## Быстрый старт

```powershell
cd antidetect

node src/cli.mjs browsers                 # что найдено в системе
node src/cli.mjs new "Магазин 1" --proxy socks5://user:pass@1.2.3.4:1080
node src/cli.mjs launch "Магазин 1"       # откроется обычное окно Chrome
```

Панель управления:

```powershell
node src/cli.mjs ui
# -> http://127.0.0.1:PORT — карточки профилей, создание, запуск, удаление
```

Проверка, что подмена реально работает:

```powershell
node test/proxy-test.mjs    # прокси-слой: http+socks5, auth, CONNECT, remote DNS
node test/selftest.mjs      # отпечатки: сверка JS-поверхностей и HTTP-заголовков
```

---

## Команды

| Команда | Что делает |
|---|---|
| `browsers` | список найденных Chromium-браузеров и версий |
| `new <name> [opts]` | создать профиль |
| `list` / `show <ref>` | список / JSON профиля |
| `set <ref> k=v ...` | изменить поля, поддерживаются точки: `canvas.noise=0.8` |
| `rm <ref>` | удалить профиль вместе с cookies |
| `launch <ref> [--url U] [--headless]` | открыть браузер |
| `ip <ref>` | внешний IP и гео через прокси профиля |
| `test [ref]` | автотест отпечатков |
| `ui [--port N]` | локальная панель |

Опции `new` / `set`: `--proxy`, `--os win\|mac\|linux\|auto`, `--locale`, `--timezone`,
`--screen 1920x1080`, `--cores`, `--memory`, `--webgl native`, `--ua native\|custom`,
`--browser chrome\|edge\|chromium\|brave`, `--seed`.

---

## Что меняется от профиля к профилю

Всё это выводится детерминированно из `seed` профиля — при перезапуске значения те же,
поэтому «плывущий» отпечаток не выдаёт подмену.

* **Canvas** — детерминированный шум, зависящий от содержимого рисунка. Один и тот же рисунок
  даёт один и тот же хэш всегда; разные профили — разные хэши. Шум на `toDataURL`, `toBlob`,
  `getImageData` (и на WebGL-canvas тоже, т.к. он идёт через тот же `toDataURL`).
* **Audio** — сдвиг на ~1e-7 в `AudioBuffer.getChannelData` и `AnalyserNode.getFloatFrequencyData`.
  Не слышно, но хэш меняется.
* **WebGL** — `UNMASKED_VENDOR_WEBGL` / `UNMASKED_RENDERER_WEBGL` из пула реальных GPU
  (Intel/NVIDIA/AMD/Apple), плюс `VENDOR`/`RENDERER`.
* **Screen** — разрешение и `availHeight` с учётом панели задач; окно всегда меньше экрана.
* **Hardware** — `hardwareConcurrency`, `deviceMemory`.
* **Locale / время** — `navigator.languages`, `Accept-Language`, `Intl`, `Date`,
  смещение таймзоны.
* **UA / Client Hints** — UA-строка, `Sec-CH-UA`, `navigator.userAgentData`
  (включая `getHighEntropyValues`).
* **Изоляция** — cookies, кэш, IndexedDB, история, расширения, вход в аккаунты.

Чего **не** делаем намеренно: не трогаем `innerWidth/outerWidth/devicePixelRatio`,
не подменяем шрифты, не лепим фейковые `PluginArray`. Это физически проверяемые величины —
подмена в них создаёт больше следов, чем убирает.

---

## Прокси

Поддерживаются `http://`, `https://`, `socks5://`, `socks5h://`, с логином и паролем.

Chrome не подключается к прокси напрямую, а к локальному бриджу (`127.0.0.1:<random>`).
Причины:

1. **Chrome не умеет авторизацию в SOCKS5.** Логин/пароль в `--proxy-server` игнорируются,
   соединение просто не устанавливается.
2. **DNS.** Для `socks5://` Chrome резолвит имена локально — это утечка мимо туннеля.
   Бридж отправляет имя домена в прокси (SOCKS5 `ATYP=3` / `CONNECT host:port`),
   резолвит всегда upstream.
3. **Одна TCP-сессия на много запросов** — авторизацию на каждый запрос извне не подставить.

Дополнительно для прокси-профилей:

* `--disable-quic` — QUIC ходит по UDP и обходит любой HTTP-прокси.
* `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` — ICE не может собрать
  host/srflx кандидатов, поэтому локальный IP не утекает через WebRTC.
* Никакого fallback на прямое соединение: если прокси не отвечает, запрос падает (502),
  а не уходит с реального IP.

---

## Тесты

`node test/selftest.mjs` поднимает локальную страницу, которая снимает отпечаток так же,
как это делает антифрод-скрипт, и сверяет с тем, что профиль должен выдавать. Проверяется
в том числе то, что видит сервер: `User-Agent`, `Accept-Language`, `Sec-CH-UA`.

Результат на этой машине (Chrome 157.0.8103.79, Windows):

```
✓ fingerprint matches the generated profile
✓ fingerprint is stable across restarts (canvas)
✓ fingerprint is stable across restarts (audio)
✓ fingerprint is stable across restarts (pixels)
✓ profile B matches its own fingerprint
✓ different profiles produce different canvas hashes
✓ different profiles produce different audio hashes
✓ different profiles produce different screen geometry
```

`node test/proxy-test.mjs` — 11 проверок: HTTP-прокси с авторизацией, CONNECT-туннель,
SOCKS5 с авторизацией, доменное имя в SOCKS5 (remote DNS), корректный отказ при неверном
пароле, отказ на неподдерживаемых схемах.

Отдельно проверяется «нативность» подмены: `toString()` у всех подменённых функций должен
возвращать `[native code]`, дескрипторы свойств — совпадать по форме с настоящими,
`navigator.languages` — быть замороженным и кэшированным (как `[Cached, Frozen]` в IDL),
в `window` не должно появляться ни одного лишнего глобала.

---

## Честно про «без дыр»

Полностью недетектируемого браузера не существует, и вот что остаётся даже здесь:

| Что | Почему остаётся | Насколько критично |
|---|---|---|
| TLS-отпечаток (JA3/JA4), HTTP/2-фреймы | формируются в сетевом стеке Chromium, из JS не видны | средне: зависит от того, смотрит ли сервер |
| Шрифты | берутся из системы, canvas-шум лишь маскирует метрики | низко-средне |
| GPU-тайминги, `WEBGL_debug_renderer_info` vs реальные лимиты | строка подменена, но список расширений и лимиты настоящие | низко |
| Worker-контекст | `addScriptToEvaluateOnNewDocument` не поддерживается в воркерах | низко, но есть |
| Внутренние страницы `chrome://` | инжект туда не ставится | низко |
| Заявленная ОС ≠ реальная | метрики шрифтов и тайминги остаются родные | **высоко** — не используйте `--os mac` на Windows без нужды |
| Поведение (мышь, тайминги, история) | это не про отпечаток браузера | высоко для сложных антифродов |

Практический вывод: держите `--os auto` (по умолчанию), запускайте **оконный** режим,
а не `--headless`, и не смешивайте в одном профиле прокси одной страны с таймзоной другой.

**Как закрыть остаток до конца** — только сборка Chromium из исходников и патчи в C++:
`third_party/blink/renderer/core/frame/navigator.cc` (UA, платформа, языки),
`.../core/html/canvas/` (шум на уровне бэкенда, а не JS),
`.../modules/webgl/` (вендор/рендерер на уровне драйвера),
свой `--fingerprint-seed` свитч и правка сетевого стека под TLS/HTTP2.
Это часы компиляции, ~100 ГБ диска и отдельная машина-сборщик — в этом проекте
сознательно выбран путь «живой Chrome + CDP + инжект», потому что он обновляется вместе
с браузером и не требует пересборки на каждый релиз.

---

## Ограничения и проблемы

* **Лаунчер должен быть жив.** Он держит CDP-сессию, которая применяет override'ы к каждой
  новой вкладке. Закрыли процесс — новые вкладки откроются без подмены. В панели управления
  каждый запуск — отдельный фоновый процесс.
* **Один профиль = один процесс.** Повторный запуск занятого профиля вернёт
  `profile is already running`; если процесс убили, удалите `profiles/<id>/.lock`.
* **Chrome не стартует: `spawn EPERM` / Mojo `Отказано в доступе`.** Браузеру нужны
  именованные каналы Windows для IPC. Под песочницей с запретом каналов он падает —
  запускайте вне такой песочницы.
* **`--headless`** оставлен для тестов. Он отличается от оконного режима по многим
  признакам, для реальной работы используйте обычный запуск.
* **Логи браузера** пишутся в `profiles/<id>/browser.log`.

---

## Правовая сторона

Инструмент предназначен для управления несколькими аккаунтами, тестирования собственных
сайтов, проверки рекламы и приватности. Он не содержит решалок капчи, автоматизации
действий или обхода авторизации. Использование для мошенничества, накруток и обхода
блокировок нарушает правила сервисов и может нарушать закон — ответственность на вас.
