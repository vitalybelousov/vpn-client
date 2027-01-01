# Сторонние компоненты

| Компонент | Версия | Лицензия | Исходный код |
|---|---|---|---|
| Xray-core | 26.11.9 | MPL-2.0 | https://github.com/XTLS/Xray-core/tree/v26.11.9 |
| Wintun, только в версии для Windows | 0.14.1 | Wintun Prebuilt Binaries License, текст в `core/LICENSE-Wintun.txt` | https://www.wintun.net/ |
| Electron | 45.8.2 | MIT | https://github.com/electron/electron/tree/v45.8.2 |
| Chromium, Node.js, FFmpeg в составе Electron | из Electron 45.8.2 | BSD, MIT, LGPL-2.1 и другие, полный список в `LICENSES.chromium.html` рядом с приложением | https://github.com/electron/electron/tree/v45.8.2 |
| React и React DOM, Scheduler | 19.3.1, 0.28.0 | MIT | https://github.com/facebook/react |
| ws | 8.23.4 | MIT | https://github.com/websockets/ws |
| yaml | 2.9.1 | ISC | https://github.com/eemeli/yaml |
| d3-geo, d3-array, internmap | 3.1.2, 3.2.5, 2.0.3 | ISC | https://github.com/d3/d3-geo |
| topojson-client | 3.1.0 | ISC | https://github.com/topojson/topojson-client |
| world-atlas, карта Natural Earth | 2.0.2 | ISC, карта в общественном достоянии | https://github.com/topojson/world-atlas |
| Значки icons.download | 2026-12-28 | лицензия сайта: можно в приложениях, нельзя раздавать набором | https://icons.download/ |

Xray-core поставляется отдельным исполняемым файлом из официального релиза. Код не изменён. Файл переименован в `tonnel-core`, чтобы приложение не путало его с ядром Happ, а в сборке для macOS он дополнительно получает локальную подпись. Исходный код этой версии доступен по ссылке выше на условиях Mozilla Public License 2.0.
