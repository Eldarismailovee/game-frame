# Развёртывание на Ubuntu 24.04 LTS

Выполняйте разделы 1–5 от root на чистом VPS с обычным Docker Engine. Подготовьте домен с проксированием через Cloudflare, режим Full (strict), сертификат Origin CA и его ключ. Проверьте поддержку HTTPS на всех поддоменах перед включением HSTS preload. Оставьте открытой вторую SSH-сессию и консоль провайдера.

## 1. Установить инструменты

Используется [репозиторий Docker для Ubuntu](https://docs.docker.com/engine/install/ubuntu/).

```bash
sudo -i
umask 077
apt-get update
apt-get install -y ca-certificates curl openssl python3 ufw nftables cron rclone nano
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod 0644 /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" >/etc/apt/sources.list.d/docker.list
chmod 0644 /etc/apt/sources.list.d/docker.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker cron
docker compose version
install -d -m 0700 /opt/myapp /etc/myapp /etc/myapp/certs /var/backups/myapp
```

Поместите проверенный релиз в /opt/myapp. В каталоге должны быть Dockerfile, docker-compose.prod.yml, deploy/, src/ и package-lock.json. Код и каталоги, из которых root запускает cron, должны быть доступны для записи только root. Не переносите .preview. Используйте одно и то же имя каталога при обновлениях, чтобы Compose находил тот же том БД.

## 2. Закрыть прямой вход до публикации портов

[Docker перенаправляет опубликованные порты до правил UFW](https://docs.docker.com/engine/network/packet-filtering-firewalls/#docker-and-ufw). [Скрипт фильтрации](cloudflare-firewall.sh) загружает [официальные диапазоны Cloudflare](https://www.cloudflare.com/ips/), добавляет разрешения UFW для обеих версий IP и фильтрует TCP 80/443 до DNAT. Если SSH слушает нестандартный порт, замените 22 **до** включения UFW.

```bash
cd /opt/myapp
SSH_PORT=22
sed -i 's/^IPV6=.*/IPV6=yes/' /etc/default/ufw
ufw allow "$SSH_PORT/tcp"
ufw default deny incoming
ufw default allow outgoing
ufw --force enable
bash deploy/cloudflare-firewall.sh --apply
ufw status verbose
nft list table inet myapp_guard
```

Остановитесь при любой ошибке. Проверьте повторный SSH-вход. Не добавляйте общие разрешения для 80/443, 3000 или 5432. Сохраните правило запуска до Docker, чтобы не открывать origin после перезагрузки.

```bash
install -d /etc/systemd/system/docker.service.d
cat >/etc/systemd/system/myapp-guard.service <<'UNIT'
[Unit]
Description=Filter origin traffic before Docker DNAT
Before=docker.service
After=ufw.service
[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f /etc/myapp/cloudflare.nft
RemainAfterExit=yes
UNIT
cat >/etc/systemd/system/docker.service.d/myapp-guard.conf <<'UNIT'
[Unit]
Requires=myapp-guard.service
After=myapp-guard.service
UNIT
systemctl daemon-reload
systemctl start myapp-guard
systemctl is-active myapp-guard
```

При изменении подсетей обновите trusted_proxies в [Caddyfile](Caddyfile), повторите --apply, проверьте список UFW и удалите устаревшие разрешения через `ufw status numbered` и `ufw delete НОМЕР`. На внешнем firewall VPS также ограничьте 80/443 сетями Cloudflare. Запретите кеширование маршрутов приложения в Cloudflare.

## 3. Создать секреты и сертификаты

Команды инициализации выполнять **только один раз**. В первой строке укажите свой домен. В редакторе вставьте Origin-сертификат и закрытый ключ в соответствующие файлы. Задайте OPENAI_API_KEY и имя существующего приватного R2-бакета. Не включайте платный доступ.

```bash
DOMAIN=editor.example.org
cd /etc/myapp
install -o root -g root -m 600 /dev/null certs/origin.pem
install -o root -g root -m 600 /dev/null certs/origin.key
nano certs/origin.pem
nano certs/origin.key
openssl x509 -in certs/origin.pem -noout -checkhost "$DOMAIN"
openssl rand -hex 48 >postgres-password
editor_password=$(openssl rand -hex 32)
cat >.env.prod <<ENV
NODE_ENV=production
PORT=3000
DATABASE_URL=postgresql://editor:$editor_password@db:5432/storyboard
SESSION_SECRET=$(openssl rand -hex 48)
OPENAI_API_KEY=
APP_ORIGIN=https://$DOMAIN
DB_POOL_MAX=15
STORYBOARD_AUDIT_KEY=$(openssl rand -hex 48)
STORYBOARD_AUDIT_KEY_VERSION=v1
POSTGRES_USER=postgres
POSTGRES_DB=storyboard
R2_BUCKET=
ENV
unset editor_password
nano .env.prod
chown root:root .env.prod postgres-password certs/origin.*
chmod 600 .env.prod postgres-password certs/origin.*
```

Файл окружения читает Compose на хосте. UID 1000 пользователя node не нужен доступ к .env.prod и ключам. Для TLS PostgreSQL подготовьте отдельный сертификат с DNS SAN db. Ниже вариант для закрытой сети. Отслеживайте срок действия и обновляйте сертификат вместе с доверенным ca.crt до истечения.

```bash
install -d -m 755 postgres-tls
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj '/CN=db' \
  -addext 'subjectAltName=DNS:db' -keyout postgres-tls/server.key -out postgres-tls/server.crt
cp postgres-tls/server.crt postgres-tls/ca.crt
chown 70:70 postgres-tls/server.key
chmod 600 postgres-tls/server.key
chmod 644 postgres-tls/*.crt
```

UID 70 относится к postgres:17-alpine. В app монтируется только открытый ca.crt. Вне VPS храните защищённые копии конфигурации, ключей и паролей. Дамп БД их не содержит.

## 4. Создать БД, применить миграции и запустить

```bash
cd /opt/myapp
export COMPOSE_ENV_FILES=/etc/myapp/.env.prod
dc() { docker compose --env-file /etc/myapp/.env.prod -f docker-compose.prod.yml "$@"; }
dc config --quiet
dc pull db caddy
dc build app
dc run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile
dc up -d --wait db
```

Только на пустой БД создайте роль приложения. Команда рассчитана на сгенерированный выше пароль из 64 шестнадцатеричных символов. Не включайте трассировку shell.

```bash
(
  set -euo pipefail
  pass=$(sed -nE 's|^DATABASE_URL=postgresql://editor:([0-9a-f]{64})@db:5432/storyboard$|\1|p' /etc/myapp/.env.prod)
  [[ $pass =~ ^[a-f0-9]{64}$ ]]
  printf "CREATE ROLE editor LOGIN PASSWORD '%s'; ALTER DATABASE storyboard OWNER TO editor;\n" "$pass" |
    dc exec -T db psql -X -v ON_ERROR_STOP=1 -U postgres -d storyboard
)
```

При обновлении сначала сделайте проверенный бэкап. Запускайте реплики только после успешной миграции и проверки девяти версий 001–009.

```bash
docker compose -f docker-compose.prod.yml run --rm app node dist/migrate.js
dc exec -T db psql -U postgres -d storyboard -c 'SELECT version FROM storyboard_migrations ORDER BY version'
dc up -d --wait
dc ps
```

При ошибке оставьте БД и том на месте. Верните предыдущую совместимую сборку. Не выполняйте `down -v` на VPS.

## 5. Проверить восстановление и включить cron

Настройте [rclone для R2](https://developers.cloudflare.com/r2/examples/rclone/) с именем remote `r2`, типом s3, provider Cloudflare, endpoint своего аккаунта, ACL private и no_check_bucket=true. Ключу нужны чтение и запись объектов только в бакете из R2_BUCKET. Настройте срок хранения и защиту от удаления в R2 отдельно.

```bash
cd /opt/myapp
rclone config --config /etc/myapp/rclone.conf
chown root:root /etc/myapp/rclone.conf
chmod 600 /etc/myapp/rclone.conf
chmod 750 deploy/backup-and-verify.sh
bash deploy/backup-and-verify.sh
crontab -e
```

После строки `backup: verified` добавьте один раз в crontab root. Время 03:15 по часам VPS.

```cron
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
15 3 * * * /bin/bash /opt/myapp/deploy/backup-and-verify.sh >>/var/log/myapp-backup.log 2>&1
```

Проверяйте код завершения и настройте оповещение об отсутствии успешного запуска за 26 часов. Нужен запас диска под восстановленную БД, WAL и локальные копии за неделю. Скрипт читает POSTGRES_USER, POSTGRES_DB и R2_BUCKET в формате KEY=value без кавычек. После тестового восстановления он загружает дамп, сверяет SHA-256 обратным чтением и только затем удаляет свои локальные дампы старше 7 дней. При ошибке R2 повторите выгрузку сохранённого файла отдельно. Периодически проверяйте восстановление на отдельном стенде из R2, включая вход и чтение проектов.

## 6. Приёмка

- [ ] Через домен проверить `curl -fsS "https://$DOMAIN/healthz"` и `curl -fsS "https://$DOMAIN/readyz"`. Оба дают 200. На хосте `dc ps` показывает публикацию 80/443 только у Caddy.
- [ ] Проверить fail-fast в одноразовом контейнере без изменения рабочих секретов. `dc run --rm --no-deps -e SESSION_SECRET= app node dist/server.js` должен завершиться с кодом 1 и указать SESSION_SECRET без его значения.
- [ ] Войти временным аккаунтом. В DevTools → Application → Cookies проверить `__Host-session`, Secure, HttpOnly, SameSite=Lax, Path=/, отсутствие Domain. Не копировать значение cookie.
- [ ] Проверить CSRF. `curl -sS -o /dev/null -w '%{http_code}\\n' -X POST -H 'Origin: https://other.invalid' "https://$DOMAIN/projects"` должен вернуть 403.
- [ ] На отдельном стенде с заглушкой OpenAI или подтверждённым бесплатным доступом запустить генерацию длительностью 8–10 секунд. После отправки запроса выполнить `dc stop -t 20 app`, оставив Caddy запущенным. В Network исходный POST должен завершиться 200 без 502, `dc ps -a app` показать выход 0. Выполнить `dc up -d --wait app`. При остатке ожидания свыше 15 секунд приложение принудительно закроет запрос. Новые запросы при остановке единственной реплики могут получить 502.
- [ ] С другой машины вне Cloudflare проверить обе команды ниже для каждого публичного IPv4 и IPv6. Заменить IP на адрес VPS, IPv6 заключить в квадратные скобки. Ожидается таймаут соединения, любой HTTP-ответ означает обход. На VPS сверить рост счётчика drop в `nft list table inet myapp_guard`.

```bash
DOMAIN=editor.example.org
IP=192.0.2.10
curl --noproxy '*' --connect-timeout 5 --resolve "$DOMAIN:80:$IP" "http://$DOMAIN/"
curl --noproxy '*' --connect-timeout 5 -k --resolve "$DOMAIN:443:$IP" "https://$DOMAIN/"
```
