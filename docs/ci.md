# PR B. Первый запуск CI

## Что проверено на GitHub 25 декабря 2026

[PR №2](https://github.com/Eldarismailovee/game-frame/pull/2) добавил доверенные проверки. В [PR №3](https://github.com/Eldarismailovee/game-frame/pull/3) первый запуск обнаружил отсутствие пакета PostgreSQL 18 на Ubuntu 24.04. [Установщик](../scripts/pg18.sh) подключает [официальный репозиторий PGDG](https://www.postgresql.org/download/linux/ubuntu/) с проверкой отпечатка ключа только на временном GitHub-hosted runner. [Повторная проверка PR](https://github.com/Eldarismailovee/game-frame/actions/runs/51752147022) и [проверка main](https://github.com/Eldarismailovee/game-frame/actions/runs/51759726521) прошли. В обоих случаях выполнены policy, quality, integration, browser с каждым значением флага и required.

Защита main требует актуальной ветки и статуса required от GitHub Actions (app ID 15368), распространяется на администраторов и запрещает force push и удаление. Обязательное независимое ревью изменений самого workflow не настроено. До назначения сопровождающего проверять такие изменения вручную.

| Закрытый тестовый PR | Сработавшая проверка | required |
|---|---|---|
| [№4](https://github.com/Eldarismailovee/game-frame/actions/runs/51760299395) | Удалённый в следующем коммите синтетический маркер найден в истории. Значение скрыто в журнале | failure |
| [№5](https://github.com/Eldarismailovee/game-frame/actions/runs/51760305685) | Посторонняя запись ZIP | failure |
| [№6](https://github.com/Eldarismailovee/game-frame/actions/runs/51760309650) | Расхождение devDependencies и lock-файла | failure |
| [№7](https://github.com/Eldarismailovee/game-frame/actions/runs/51760315781) | Правка только lock-файла с пересборкой ZIP | failure |
| [№8](https://github.com/Eldarismailovee/game-frame/actions/runs/51760322316) | Пропуск integration при успешных policy и quality | failure |

## Порядок включения в новом репозитории

1. Базовый [PR №2](https://github.com/Eldarismailovee/game-frame/pull/2) включает ESLint 10 и политику поверх миграций 001–006. Миграции 007–008 и workflow идут следующим PR.
2. **Первый PR без workflow.** Отдельно проверить и принять в main каталог scripts, .gitleaks.toml и пересобранные ZIP. Проверяющий сверяет код проверок, список поставляемых путей и контрольные суммы Gitleaks. На этом шаге выполнить полный исторический скан чистого клона из доверенной копии Gitleaks 8.30.1. Пример команды для уже проверенного конфига в корне клона

   ```bash
   gitleaks git --config .gitleaks.toml --ignore-gitleaks-allow --redact=100 --log-opts=--all .
   ```

3. **Следующий PR с workflow.** Обновить базу ветки и добавить .github/workflows/ci.yml. Для pull_request проверяется SHA головы PR, для push в main — SHA после push. Доверенные файлы извлекаются из базового SHA события, а диапазон коммитов начинается после merge-base. Отсутствующий или нулевой BASE_SHA блокирует запуск. В этой ситуации восстановить доверенную историю и создать новый PR от проверенной базы. Брать проверки из недоверенной ветки нельзя.
4. На GitHub проверить оба режима browser и required на успешном и отрицательном прогоне. Защитить основной workflow и файлы политики обязательным ревью сопровождающего через правила репозитория. Назначить required обязательным статусом main. Сам YAML не может запретить автору PR переписать собственный workflow. Защиту ветки настраивает администратор.
5. Изменения правил и узкие исключения Gitleaks проводить отдельным PR с причиной и сроком пересмотра. Политика не доверяет комментариям gitleaks:allow. Исключения для lock-only и смены источника по тексту PR или переменной окружения отсутствуют. Пока защищённый механизм одобрения не согласован, такие изменения блокируются.

## Обновление ZIP

В корне проиндексировать только предназначенные для поставки изменения. Пересборка берёт файлы из индекса Git через временное дерево. Непроиндексированные файлы в поставку не попадут. Команда --build заменяет обе локальные копии ZIP.

```bash
python3 -B scripts/check-archives.py --build "$(git write-tree)"
git add storyboard-docs.zip storyboard-mvp.zip
python3 -B scripts/check-archives.py "$(git write-tree)"
```

Манифесты в scripts/check-archives.py задают корневые файлы и разрешённые типы по каталогам. Документация содержит также examples и release. MVP включает документы, приложение, тесты и SQL отчёта. Служебные файлы CI остаются в репозитории. Лимиты на запись и архив в распакованном виде составляют 4 и 24 МиБ. Для проверки уже созданного коммита использовать `python3 -B scripts/check-archives.py HEAD`.

## Воспроизведение

В чистом клоне нужны Node.js 24, npm, Python 3, Git, Bash, PostgreSQL 18, Chromium и проверенный Gitleaks 8.30.1 в PATH. Сверить SHA-256 архива и бинарника по ci.yml. Начать с доверенной проверки до установки npm. В примере main соответствует проверенной базовой ревизии.

```bash
set -euo pipefail
export BASE_SHA="$(git rev-parse main)" HEAD_SHA="$(git rev-parse HEAD)"
trusted="$(mktemp -d)"
for file in scripts/check-archives.py scripts/check-lock.mjs scripts/policy.sh .gitleaks.toml; do
  git cat-file blob "$BASE_SHA:$file" > "$trusted/${file##*/}"
done
touch "$trusted/.gitleaksignore"
if git cat-file -e "$BASE_SHA:.gitleaksignore" 2>/dev/null; then
  git cat-file blob "$BASE_SHA:.gitleaksignore" > "$trusted/.gitleaksignore"
fi
bash "$trusted/policy.sh"
npm ci
node --test scripts/check-lock.test.mjs
python3 -B -m unittest discover -s scripts
npm run lint && npm run typecheck && npm run format:check && npm run build
python3 -B release/check.py
python3 -B -m unittest discover -s release
python3 -B release/test_check.py | node release/parity.mts
```

Для следующих трёх запусков подготовить **три отдельные чистые копии** с npm ci, без .preview, без рабочих секретов, от непривилегированного пользователя. На общей машине использовать разные порты. Для Chromium вне /usr/bin/chromium задать CHROMIUM.

```bash
bash scripts/cluster.sh integration
PORT=4361 STORYBOARD_REPORTS_ENABLED=false bash scripts/cluster.sh browser
PORT=4362 STORYBOARD_REPORTS_ENABLED=true bash scripts/cluster.sh browser
```

Для проверки отказов использовать изолированный репозиторий без remote. Проверять отрицательные изменения на отдельных ветках от main. В случае рассинхронизации или lock-only пересобрать ZIP из тестового дерева, чтобы проверить именно отказ проверки зависимостей. Для секрета использовать только случайный синтетический маркер из scripts/test_gitleaks.py. Значение маркера не включать в отчёт. Скрипт scripts/test_required.py воспроизводит последний shell-шаг при успехе, ошибке, пропуске, отмене и отсутствии результата каждой зависимости. При повторной проверке на GitHub создавать временные PR с синтетическими данными и закрывать их без слияния.
