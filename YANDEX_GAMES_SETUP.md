# Перенос серверной части Case Arena в Yandex Cloud

Код находится в ветке `yandex-games-adaptation`. Основная ветка не изменена.

## Архитектура

- **Cloud Functions (Node.js 22)** — HTTP API и отдельный WebSocket relay.
- **Managed Service for YDB** — постоянные профили, общие выпадения, реферальные связи, комнаты и подключения «Штурма».
- **Два API Gateway** — HTTPS для REST и WSS для сетевой игры.
- **Yandex Games SDK** — облачная идентичность игрока и платформенные функции.

## REST API

Функции перечислены в `yandex/backend/index.js`: рейтинги, общая лента выпадений, синхронизация профиля, рефералы и health-check. Таблицы создаются при первом обращении.

## WebSocket «Штурма»

- `yandex/backend/ws.js` — безсерверный relay, который сохраняет комнаты и подключения в YDB.
- `yandex/websocket-api-gateway.openapi.yaml` — шаблон WSS API Gateway.
- `index.html` — клиент сохраняет прежний протокол: `hi`, `ping`, `list`, `create`, `join`, `leave`, `meta`, `to`, `rooms`, `joined`, `peer`, `gone`, `closed`, `m`.
- Клиент в окружении Яндекс Игр использует `CASE_ARENA_WS_URL`. Для обычного браузера и локальной сети остаётся прежнее подключение.

WebSocket API Gateway находится в Preview. Соединения ограничены временем жизни 60 минут и закрываются после 10 минут бездействия; клиент игры отправляет ping каждые 2 секунды, но автоматическое переподключение при разрыве матча ещё не реализовано. Максимум сообщения на стороне relay ограничен 28 КБ, чтобы не превышать ограничения кадров API Gateway. См. [официальную документацию WebSocket](https://yandex.cloud/ru/docs/api-gateway/concepts/extensions/websocket).

## Что нужно создать в Yandex Cloud

### 1. База YDB

1. Создай Managed Service for YDB в режиме Serverless.
2. Создай сервисный аккаунт для Cloud Functions и выдай ему роль `ydb.editor` на базу.
3. Скопируй полный путь к базе для `YDB_CONNECTION_STRING`:
   `grpcs://ydb.serverless.yandexcloud.net:2135/<полный_путь_к_базе>`.

### 2. REST функция и шлюз

Следуй инструкции в разделе REST ниже:
- функция `case-arena-api`, runtime `nodejs22`, entrypoint `index.handler`, 512 МБ, timeout 10 секунд;
- загрузи ZIP содержимого `yandex/backend` (index.js, ws.js, package.json, catalog.json);
- укажи `YDB_CONNECTION_STRING`;
- REST Gateway создаётся по `yandex/api-gateway.openapi.yaml`, подставь `FUNCTION_ID` и `GATEWAY_SERVICE_ACCOUNT_ID`;
- Gateway service account получает `serverless.functions.invoker` на REST функцию;
- домен шлюза укажи в `CASE_ARENA_API_URL`.

### 3. WebSocket функция и шлюз

1. Создай отдельную Cloud Function `case-arena-ws` с runtime `nodejs22`, entrypoint `ws.handler`, памятью 512 МБ и timeout 10 секунд. Её сервисному аккаунту назначь роль `ydb.editor` на базу данных.
2. Загрузи тот же ZIP содержимого `yandex/backend`.
3. Укажи ту же переменную `YDB_CONNECTION_STRING` и назначь функции сервисный аккаунт с ролью `ydb.editor` на той же базе.
4. Создай отдельный API Gateway из `yandex/websocket-api-gateway.openapi.yaml`. Замени:
   - `WS_FUNCTION_ID` — ID функции `case-arena-ws`;
   - `WS_GATEWAY_SERVICE_ACCOUNT_ID` — ID сервисного аккаунта, от имени которого шлюз вызывает функцию.
5. Выдай сервисному аккаунту из `WS_GATEWAY_SERVICE_ACCOUNT_ID` роль `serverless.functions.invoker` на WebSocket функцию. Отдельно выдай сервисному аккаунту, назначенному самой Cloud Function, роль `api-gateway.websocketBroadcaster` на каталог с WebSocket-шлюзом: именно функция отправляет сообщения подключённым игрокам.
6. Скопируй домен шлюза и укажи в `yandex-config.js`:
   `window.CASE_ARENA_WS_URL = 'wss://<домен-шлюза>/ws';`

### 4. Сборка и проверка

1. Укажи REST и WSS адреса в `yandex-config.js`.
2. Обнови архив игры в черновике Яндекс Игр.
3. Проверь REST по `https://<REST-домен>/api/health`.
4. Проверь WSS: подключение должно пройти, затем клиент отправляет `hello` и получает `hi`; далее создай комнату с одного экземпляра игры и зайди по коду со второго.

## Прежняя инструкция REST (подробности)

1. Создай **Managed Service for YDB** в режиме Serverless.
2. Создай сервисный аккаунт для Cloud Function и выдай ему роль `ydb.editor` на базу данных.
3. Создай Cloud Function с именем `case-arena-api`.
4. Загрузи ZIP-архив содержимого папки `yandex/backend` (внутри архива корневые файлы `index.js`, `ws.js`, `package.json`, `catalog.json`).
5. Для версии функции выбери runtime `nodejs22`, entrypoint `index.handler`, память 512 МБ, timeout 10 секунд.
6. Добавь переменную окружения `YDB_CONNECTION_STRING`.
7. Создай REST API Gateway по OpenAPI-файлу, подставив ID функции и сервисного аккаунта.
8. Выдай аккаунту шлюза роль `serverless.functions.invoker` на функцию.
9. Впиши HTTPS-домен шлюза в `yandex-config.js`.

## Ограничения и безопасность

- WebSocket API Gateway находится в Preview; время жизни подключения — до 60 минут, idle timeout — 10 минут. Игра отправляет ping каждые 2 секунды, но при закрытии соединения матч завершится. Автоматическое восстановление матча после переподключения не реализовано.
- Размер одного сообщения relay ограничен 28 КБ. Более крупные сообщения будут отклоняться; в игровом протоколе обычные сообщения состояния рассчитаны на компактные пакеты.
- Данные комнат хранятся в YDB. При потере disconnect-события соединение будет очищено после истечения срока хранения (65 минут).
- ID/secret профиля и мягкие серверные ограничения не являются полной античит-защитой. Проверка подписи Yandex Player на сервере ещё не реализована.
- Старые локальные JSON-файлы Render автоматически не импортируются. Если резервные файлы существуют, их нужно отдельно импортировать.
- YDB, Cloud Functions и REST API Gateway могут тарифицироваться. WebSocket API Gateway в документации помечен как Preview.

