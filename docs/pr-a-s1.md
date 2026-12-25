# Проверка зависимостей и защиты JSX

На Node.js 24.24.0 с npm 11.13.0 проект использует TypeScript 5.9.3. Настройка legacy-peer-deps сохранена. Совместимость проверена по манифестам установленных пакетов, дереву npm и тестам. Символ ∨ в таблице означает альтернативы диапазона.

| Зависимость | Версия | peerDependencies | engines.node |
|---|---|---|---|
| eslint | 10.17.0 | jiti * (необязательный) | ^20.19.0 ∨ ^22.13.0 ∨ >=24 |
| typescript-eslint | 8.77.0 | eslint ^8.57.0 ∨ ^9.0.0 ∨ ^10.0.0, typescript >=4.8.4 <6.1.0 | ^18.18.0 ∨ ^20.9.0 ∨ >=21.1.0 |
| typescript | 5.9.3 | Нет | >=14.17 |
| @eslint-community/eslint-utils | 4.10.1 | eslint ^6.0.0 ∨ ^7.0.0 ∨ >=8.0.0 | ^12.22.0 ∨ ^14.17.0 ∨ >=16.0.0 |

## Решение 25 декабря 2026

Ветка ESLint 9 снята с поддержки. У eslint-plugin-react 7.37.5 диапазон peerDependencies заканчивается на ^9.7. Для перехода на ESLint 10 единственное используемое правило заменено локальным storyboard/no-danger в [конфигурации](../eslint.config.mjs). Правило проверяет атрибут dangerouslySetInnerHTML у обычных и пользовательских компонентов, а также статические ключи в непосредственно переданном через spread объекте. storyboard/no-html-writes проверяет DOM с помощью getPropertyName. Динамические ключи, существующие объекты props и косвенные вызовы требуют отдельного ревью.

[16 тестов](../tests/lint.test.ts) проверяют конкретные идентификаторы ошибок, охват TS, TSX, MTS и разрешённый вывод текста. Сценарий S1 в [Chromium](../tests/browser.ts) проверяет буквальное отображение текста до и после сохранения.

npm audit до и после перехода сообщил о 0 известных уязвимостей. Количество зависимостей по отчёту npm сократилось с 346 до 215, включая 69 производственных в обоих случаях. npm ls --all не выявил конфликтов. npm outdated показывает более новые основные версии TypeScript и @types/node. Обе сохранены в согласованных ветках, поскольку проект ориентирован на Node 24 и TypeScript 5.9.3. Повторять аудит при изменении lock-файла.

## Воспроизведение

```bash
npm ci
npm audit
npm ls --all
npm run lint
node --test tests/lint.test.ts
```

Дерево инструментов на момент проверки

```text
npm ls eslint typescript-eslint typescript --all
storyboard-preview@ .
├─┬ @eslint-community/eslint-utils@4.10.1
│ └── eslint@10.17.0 deduped
├── eslint@10.17.0
├─┬ typescript-eslint@8.77.0
│ ├─┬ @typescript-eslint/eslint-plugin@8.77.0
│ │ ├─┬ @typescript-eslint/type-utils@8.77.0
│ │ │ ├── eslint@10.17.0 deduped
│ │ │ └── typescript@5.9.3 deduped
│ │ ├── eslint@10.17.0 deduped
│ │ ├─┬ ts-api-utils@2.5.0
│ │ │ └── typescript@5.9.3 deduped
│ │ └── typescript@5.9.3 deduped
│ ├─┬ @typescript-eslint/parser@8.77.0
│ │ ├── eslint@10.17.0 deduped
│ │ └── typescript@5.9.3 deduped
│ ├─┬ @typescript-eslint/typescript-estree@8.77.0
│ │ ├─┬ @typescript-eslint/project-service@8.77.0
│ │ │ └── typescript@5.9.3 deduped
│ │ ├─┬ @typescript-eslint/tsconfig-utils@8.77.0
│ │ │ └── typescript@5.9.3 deduped
│ │ └── typescript@5.9.3 deduped
│ ├─┬ @typescript-eslint/utils@8.77.0
│ │ ├── eslint@10.17.0 deduped
│ │ └── typescript@5.9.3 deduped
│ ├── eslint@10.17.0 deduped
│ └── typescript@5.9.3 deduped
└── typescript@5.9.3

```
