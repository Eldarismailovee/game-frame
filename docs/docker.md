# Production в Docker Compose

[Dockerfile](../Dockerfile) собирает frontend, dist/server.js, dist/migrate.js и девять SQL-файлов. Для сверки версии промпта нужен также исходный release/storyboard-v1.json. Он копируется отдельно. Сервер запускается через Node под пользователем node. В [Compose](../docker-compose.prod.yml) доступны снаружи только порты Caddy 80 и 443. PostgreSQL 17 хранит данные в томе pgdata.

Для чистой Ubuntu выполните [инструкцию для VPS](../deploy/RUNBOOK.md), включая фильтрацию трафика до DNAT и проверку восстановления из дампа.

## Подготовка хоста

Подготовить файлы вне репозитория. Команды ниже рассчитаны на обычный Docker Engine на Linux без переназначения UID. Для rootless Docker проверить соответствие UID перед настройкой прав.

| Путь на хосте | Назначение |
|---|---|
| /etc/myapp/.env.prod | Заполненный [шаблон](../.env.prod.example), доступ только оператору. APP_ORIGIN должен быть вида `https://editor.example.org` без слеша и порта. |
| /etc/myapp/certs/origin.pem и origin.key | [Cloudflare Origin CA](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/) для домена приложения. Включить проксирование DNS и Full (strict). Для прямого обращения к серверу браузер может не доверять Origin CA. |
| /etc/myapp/postgres-password | Отдельный пароль администратора PostgreSQL в однострочном файле, доступ только оператору. Этот файл монтируется только в db. |
| /etc/myapp/postgres-tls/server.crt и server.key | Сертификат PostgreSQL с DNS SAN `db` и его закрытый ключ. На проверенном postgres:17-alpine пользователь postgres имеет UID/GID 70. Для ключа установить владельца 70:70 и режим 0600. |
| /etc/myapp/postgres-tls/ca.crt | Открытый сертификат CA, подписавшего сертификат БД. Должен читаться пользователем node. Закрытый ключ CA хранить отдельно от каталогов монтирования. |

Каталоги с сертификатами монтируются только для чтения. Не использовать ключ Cloudflare для PostgreSQL. Приложение получает только ca.crt. Указать в DATABASE_URL роль editor, адрес db:5432 и базу storyboard. Формат строки `postgresql://editor:PASSWORD@db:5432/storyboard`. Специальные символы пароля кодировать для URL. Использовать разные секреты для СУБД, роли editor и сессий. Не задавать TLS_KEY_PATH и TLS_CERT_PATH для app. Внешний HTTPS обслуживает Caddy.

[Конфигурация Caddy](../deploy/Caddyfile) доверяет CF-Connecting-IP только из опубликованных диапазонов [IPv4](https://www.cloudflare.com/ips-v4/) и [IPv6](https://www.cloudflare.com/ips-v6/). Сверять список при обновлениях. Ограничить доступ к origin на хосте адресами Cloudflare. Проверить готовность всех поддоменов к HSTS includeSubDomains и preload. Заголовок сам по себе не регистрирует домен в списке preload.

Внутри frontend_public адрес Caddy закреплён за 172.30.230.2, динамические адреса берутся из 172.30.230.8/29. Если сеть 172.30.230.0/28 занята, согласованно изменить subnet, ip_range, ipv4_address и TRUSTED_PROXY_IPS в Compose. В backend_internal входят только приложение и БД.

## Первый запуск на пустой БД

Выполнять из корня. Аргумент --env-file нужен для подстановки APP_ORIGIN в конфигурацию Caddy. Не выводить полную конфигурацию с секретами в журнал.

```bash
storyboard_compose() {
  docker compose --env-file /etc/myapp/.env.prod -f docker-compose.prod.yml "$@"
}
storyboard_compose config --quiet
storyboard_compose build app
storyboard_compose up -d --wait db
storyboard_compose exec db psql -U postgres -d storyboard -v ON_ERROR_STOP=1
```

В интерактивном psql создать роль без прав суперпользователя. В запросе пароля ввести исходный пароль editor из конфигурации.

```sql
CREATE ROLE editor LOGIN;
\password editor
ALTER DATABASE storyboard OWNER TO editor;
\q
```

Применить миграции один раз до запуска реплик. Проверка готовности выполняет SELECT 1 и не подтверждает наличие схемы.

```bash
storyboard_compose run --rm --no-deps app node dist/migrate.js
storyboard_compose exec db psql -U postgres -d storyboard -c 'SELECT version FROM storyboard_migrations ORDER BY version'
storyboard_compose run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile
storyboard_compose up -d --wait app caddy
storyboard_compose ps
```

Проверить версии 001–009, статусы healthy у db и app, HTTPS через домен Cloudflare, /healthz, /readyz, вход и сохранение проекта. На обновлении существующего тома пропустить создание роли. Сохранить резервную копию до миграций. Не использовать down -v для рабочей БД. Изменённый Caddyfile применять через `storyboard_compose up -d --force-recreate caddy`.

## Проверка в изолированной среде

Локально проверены сборка образа, установка без devDependencies, повторный запуск миграций, TLS до БД, редирект 308, gzip, zstd, защитные заголовки, регистрация, вход и сохранение сессии после остановки app. При подмене CF-Connecting-IP с недоверенного адреса продолжал действовать лимит по IP. Для теста использованы временные сертификаты и случайные порты на 127.0.0.1. Реальный домен, Cloudflare и внешние API не проверялись.
