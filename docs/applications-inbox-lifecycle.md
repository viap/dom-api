# Application visibility protocol

`ApplicationLifecycleService` owns trash/restore admission, recovery and receipts.
`application-lifecycle-policy.ts` owns effects, retained cancellations and opaque
versions. Administrative projection remains in `ApplicationsService`; message
history and delivery reconciliation belong to `ApplicationMessagesController`.

## Stored phases and ownership

Trash advances `reserved → admitted → issues_closed → dependencies_applied →
visibility_applied → completed`. Restore advances `reserved → admitted →
visibility_applied → completed`. Completion publishes `lifecycleReceipts` and
removes `lifecycleOperation` in the same CAS. Before admission, a terminal rejection
stores its error under the same key. A retryable `application_busy` in
`reserved` releases only the caller's certain reservation without recording a
receipt. A server failure leaves the operation pending for recovery. After
admission an unavailable registration on explicit restore records
`application_registration_unavailable` under the same key. It never silently
falls back to visibility-only restoration.

Each marker carries key, actor, fingerprint, monotonically allocated generation,
phase, effects and a process owner. Recovery runs at startup and every second
independently of feature flags. Concurrent execution by another live owner is
not takeover permission. A `MongoNetworkError` or `MongoOperationTimeoutError`
caught by `advance` marks the command uncertain and
keeps its fence; age alone does not release it. Operational reconciliation of
such uncertainty is separate from normal phase recovery.

`unownedApplication()` excludes lifecycle, editor attempts,
active save, handoff reservation, reply and delivery
owners. Handoff creation/acceptance acquires this same parent boundary.
Accepted therapy retains its independent access and handoff revision. Trash
revocation uses a per-operation entry in the therapy request history before
CAS-updating the parent; a retry cannot append the entry again.

The last primary read of pending inbound replies precedes admission. A prior
reply rejects the command without effects. A later reply waits for the admitted
command, then restores only visibility and increments reply revision once.
History uses `{action, at, by, operationId?}`; `by` is a display name or
`telegram`, never a recipient address. The public trash DTO omits actor IDs,
receipts and ownership markers.

## Участие в мероприятии

Обработчик Event занимает события в порядке ID до захвата заявки. Счётчик исключает заготовки и отменённое участие. Архивация статуса на него не влияет. Публикация и восстановление используют выделенное соединение с той же базой. При потере ответа нельзя освобождать ресурс по возрасту. Требуются сверка владельца и результата записи, защита от запоздалого обновления и проверка актуальной вместимости и времени MongoDB. Восстановление видимости оставляет участие отменённым. При захвате и после резервирования регистрации сравнивается исходный снимок BSON. Это учитывает строковый идентификатор старой регистрации и порядок полей. Несогласованные зависимости (`dependency_present`) запрещают перемещение и восстановление с ответом `409 application_removal_forbidden`. Его явный возврат требует отдельного флага и свободного места.

Recovery также обходит `Application.registrationWrite` без Event-маркера. Требуются доказанная остановка владельца из исходного ключа, drain не менее 5 секунд и отсутствие любого Event-маркера этой заявки. CAS проверяет ключ/поколение lease и `registrationGeneration`, снимает только этот lease и увеличивает поколение. Это закрывает падение между claim и finally и позднее появление claim после снятия, не нашедшего запись. Живой, неизвестный или находящийся на другом хосте владелец не освобождается по возрасту; требуется отдельная операторская сверка. Ошибка строки Event, claim или intakePending не мешает следующим строкам. Ошибка startup recovery логируется; обязательная проверка доступности выделенного подключения по-прежнему прерывает запуск.

## Ручная сверка регистрации после смены хоста или повторного PID

Процедура относится к выпуску «заявки первыми» (§8 плана). Это инструкция для согласованного операторского окна, а не разрешение запускать команды в рабочей базе при локальной проверке документа.

### Граница автоматического восстановления

Источники истины: [registration-operation.ts](../src/events/registration-operation.ts), [EventRegistrationService](../src/events/event-registration.service.ts), [RegistrationConnection](../src/events/registration-connection.ts), [ApplicationLifecycleService](../src/applications/application-lifecycle.service.ts), [редактор](../src/applications/application-write-attempt.ts) и [операторский инструмент](../scripts/application-inbox-recovery.js).

`registrationOwnerStopped()` принимает только исходный `host`. Для своего PID он различает `instanceId` и время запуска; для другого PID требует `ESRCH`. Смена хоста, занятый посторонним процессом прежний PID и `EPERM` оставляют защиту бессрочно. Пять секунд отсчитываются после подтверждения остановки, не от возраста записи. Перезапуск на новом хосте, TTL и ожидание этого не исправляют.

Есть два места зависания:

- `Event.registrationOperation`: Events занимаются по ID до Application. Несколько Events могут относиться к одной команде. После прерванного recovery `key`/`owner` принадлежат восстановителю, а исходный ключ целевой записи — `targetKey ?? key`. Поколение Event не равно поколению lease заявки.
- `Application.registrationWrite` без Event-маркера: владелец извлекается из JSON-ключа lease. `claimApplication()` увеличивает `registrationGeneration` и записывает новое поколение в lease. Отдельный случай — `intakePending` с поколением 1: это заготовка, не опубликованная заявка и не lease редактора.

Recovery обрабатывает Events, затем orphan leases и заготовки. Он ограждает Application до освобождения Event. `application-inbox-recovery.js list/resume` поддерживает только `lifecycleOperation`, `writeAttempt`, `deliveryOperation` с `uncertain`: регистрация и intake в его список не входят. Его `stopped()` тоже требует исходный хост и свободный PID. Подтверждающий флаг этого не обходит. Не подставляйте выдуманный SLOT и не меняйте host/PID/instance/ключ/время запуска в БД или окружении ради прохождения проверки.

### 1. Отключить отправки, остановить писателей, доказать drain

1. Закройте допуск новых HTTP/WS-команд, public intake и административных изменений. Выключите четыре флага inbox из [контракта](applications-inbox.md); они не останавливают допущенные команды и recovery. Остановите все экземпляры Bot и иных отправителей, polling, очереди и автоматические перезапуски. На время сверки исключите их исходящий доступ к Telegram. Только `APPLICATION_MESSAGING_ENABLED=false` недостаточно для всех уведомлений и уже выданных разрешений. Не стирайте очередь, grant, `received` и неизвестные исходы.
2. Остановите все API, включая старые хосты/контейнеры, PM2/watch, тестовые и резервные экземпляры, recovery, задания и ручных писателей. Отключите автозапуск и отложенные задания. После shutdown подтвердите отсутствие процессов и подключений. Доступ к записи сохраняется только выделенному операторскому соединению. Не запускайте приложение для получения DI-сервиса: bootstrap начинает recovery.
3. В закрытом акте сопоставьте исходные host/PID/instance/startedAt с журналом supervisor/ОС. При смене хоста подтвердите выключение/изоляцию старой машины и невозможность её повторного доступа к БД; недоступность SSH не доказательство. При повторном PID установите идентичность и время запуска нового процесса. Не завершайте посторонний процесс только ради `ESRCH`.
4. DBA проверяет на обслуживающих узлах MongoDB активные и ожидающие команды, транзакции, сессии и подключения прежних писателей, включая выделенное registration-соединение. Проверка `$currentOp` должна видеть всех пользователей (`allUsers: true`), ожидающие операции и простаивающие сессии/транзакции. Проверки одного пользователя/соединения недостаточно. Не публикуйте тела команд: они могут содержать анкеты и секреты. При необходимости DBA отменяет зависшие операции и подтверждает фактическое завершение; ответ на запрос отмены сам по себе не доказывает drain.
5. После последней завершившейся команды выдержите не менее 5 секунд и повторите проверку отсутствия прежних команд/транзакций и невозможности их повторной постановки. `socketTimeoutMS=5000` и `maxTimeMS=4000` не доказывают серверное завершение. Читайте current primary. При смене primary, новом писателе, потере доступа или неполной видимости повторите доказательство drain. Перед снятием следующего барьера подтвердите устойчивость предыдущей записи по принятой для этой БД политике durability.

Нет доказательства остановки **всех** писателей и drain — никаких ручных записей, даже снятия `uncertain`. В акте сохраняйте технические подтверждения, не содержимое заявок; полный резервный снимок храните отдельно с ограниченным доступом.

### 2. Зафиксировать снимки и проверить возможность продолжения

Читайте raw BSON из `events` и `applications`, без Mongoose defaults/populate, DTO и JSON-преобразования. Сохраните полные снимки затрагиваемых строк, включая маркеры, поколения и различие отсутствующего поля и `null`. В native driver сохраняйте BSON-типы чисел (`promoteValues: false`); закрытая копия может использовать BSON/EJSON без relaxed-преобразования. Не печатайте документы или ключи в терминал, shell history, тикет и журнал: ключ регистрации содержит сведения об инфраструктуре.

Найдите все Events по `registrationOperation.applicationId`, а также по `key`/`targetKey` исходной команды; один ключ не должен относиться к разным Applications. Не ограничивайтесь `source.entityId`: редактор мог переносить участие между двумя Events. Проверьте ссылки в обе стороны, `source`, `payload.eventId`, domain, `formType`, `registrationCancelledAt`, фазу и сохранённую команду. Сохраняйте старые строковые/ObjectId-ссылки по правилам [application-registration.ts](../src/applications/application-registration.ts). Неоднозначная ссылка запрещает процедуру, а не разрешает её ручное исправление.

Сопоставьте `applicationOperation.key/generation` Event с lifecycle-командой, `lifecycleGeneration` и квитанциями; редактор — с `writeAttempt`, `activeSave`, `reservation` и `ApplicationEditorOperation` по applicationId/actor/operationId/fingerprint. Проверьте handoff и обратные ссылки therapy request, creation/reply события, сообщения, назначения, notification links, незавершённые выдачи и историю. Несовместимые поколения, другой lease, конфликтующие команды, повреждённые данные или смесь копий разных моментов требуют отдельного разбора. Не определяйте бизнес-исход по HTTP-таймауту или одному уведомлению.

**До первой ручной записи** определите службу, которая продолжит оставшуюся команду. `ApplicationLifecycleService.finish()` и `editorOwnerStopped()` тоже отвергают другой хост/занятый чужой PID; очистка registration lease этого не исправляет. При таком незавершённом владельце допустимо вернуть подлинный исходный хост и дождаться нормального освобождения PID под изоляцией. Нельзя переименовать новый хост, добиваться нужного PID или переписать владельца. Если штатное продолжение недоступно, оставьте барьеры: нужен отдельный механизм подтверждённого восстановления, описанный в ограничении ниже. Опубликованный intake без такой команды продолжает существующий initializer; заготовка не публикуется повторно.

### 3. Полные CAS и порядок освобождения

Ниже спецификация единичных операторских записей после шагов 1–2, не новый скрипт или HTTP-команда. Используйте native driver последовательно, без upsert и автоматического retry (`retryWrites: false`, `retryReads: false`, `readPreference: 'primary'`, `promoteValues: false`). URI/учётные данные берутся из защищённого окружения, не аргументов команды; база явно сверяется с `MONGO_DBNAME`. Полный снимок и явные ключ/поколение сравниваются **в одном фильтре записи**. Только `_id`, возраст или ключ недостаточны.

В выражениях `a`/`e` — полные проверенные raw BSON Application/Event из закрытой операторской сессии; `w`, `p`, `o` — сохранённые `registrationWrite`, `intakePending`, `registrationOperation`; `k = o.targetKey ?? o.key`. Вспомогательные выражения сами ничего не читают и не записывают:

```js
const exactField = (row, field) => Object.hasOwn(row, field)
  ? { [field]: row[field] }
  : { [field]: { $exists: false } };
const exactRow = (row) => ({
  _id: row._id,
  $expr: { $eq: ['$$ROOT', { $literal: row }] },
});
```

`exactRow` сравнивает полный документ, включая маркер и бизнес-поля; `$literal` защищает значения со знаком `$` от интерпретации как выражения. Перед следующим шагом перечитайте строку: она может отличаться только подтверждённой предыдущей записью процедуры. Не принимайте неожиданное изменение за новый снимок. Update успешен только при `matchedCount === 1 && modifiedCount === 1`, delete — `deletedCount === 1`. Ноль, таймаут или потерянный ответ останавливают последовательность: установите исход на primary до любого повтора. Не увеличивайте поколение повторно вслепую.

**A. Есть Event.registrationOperation.** Сохраняйте все Event-маркеры до ограждения Application. Обрабатывайте Events по ID; сверяйте согласованность `kind`, исходного `k`, applicationId и связанной команды.

| Состояние после drain | Фильтр | Единственное разрешённое изменение |
| --- | --- | --- |
| `kind=intake`, заготовка содержит только `_id` и `intakePending`, `p.key === k`, поколение 1 | `{...exactRow(a), intakePending: p, 'intakePending.key': k, 'intakePending.generation': 1}` | `deleteOne(filter)` этой заготовки; не публиковать и не создавать заново |
| `kind=intake`, опубликованная строка без `intakePending` | Полный снимок и сверенные связи; ручной записи в неё нет | Сохранить опубликованную заявку и подтверждённый успех; initializer продолжит прежнее событие |
| `kind=edit/visibility`, опубликованный родитель с lease исходного `k` | `{...exactRow(a), registrationWrite: w, 'registrationWrite.key': k, 'registrationWrite.generation': w.generation, ...exactField(a, 'registrationGeneration')}` | `updateOne(filter, {$unset: {registrationWrite: ''}, $inc: {registrationGeneration: 1}})` |
| `kind=edit/visibility`, опубликованный родитель уже без lease | `{...exactRow(a), ...exactField(a, 'registrationWrite'), ...exactField(a, 'registrationGeneration')}`; lease только отсутствует или `null` | `updateOne(filter, {$inc: {registrationGeneration: 1}})`; оградить поздний claim **до** Event release |
| После подтверждённого ограждения Application, каждый Event | `{...exactRow(e), registrationOperation: o, 'registrationOperation.key': o.key, 'registrationOperation.generation': o.generation, 'registrationOperation.phase': o.phase, ...exactField(e, 'registrationRevision')}` | `updateOne(filter, {$unset: {registrationOperation: ''}, $inc: {registrationRevision: 1}})` |

Lease должен иметь `applicationId === String(a._id)` и поколение, согласованное с `registrationGeneration`. Не приравнивайте его к `o.generation`: Event recovery увеличивает своё поколение независимо. Чужой lease или неожиданный `intakePending` запрещает освобождение. Если intake-родитель отсутствует, продолжать можно лишь при доказанном отсутствии публикации/связей и drain; отсутствие после подтверждённого удаления заготовки этой процедурой ожидаемо. Отсутствующий Application для edit/visibility здесь требует отдельного разбора, хотя автоматический recovery умеет освобождать Event без родителя.

Для нескольких Events одной команды достаточно одного подтверждённого ограждения Application при непрерывной остановке писателей. При прерывании сохраняйте оставшиеся маркеры и акт сделанных шагов. Удаление заготовки закрывает поздний `findOneAndReplace`, поскольку публикация не использует upsert. Увеличение `registrationGeneration` закрывает поздний claim, снятие точного lease — зависимую запись. Нельзя сначала освободить Event, затем заниматься Application.

**B. Есть только Application.registrationWrite.** Повторно подтвердите отсутствие **любого** Event-маркера с `registrationOperation.applicationId === String(a._id)` и маркеров того же исходного ключа. Разберите владельца из `w.key`, сверьте applicationId и поколение. Для опубликованной согласованной строки:

```js
const filter = {
  ...exactRow(a),
  registrationWrite: w,
  'registrationWrite.key': w.key,
  'registrationWrite.generation': w.generation,
  ...exactField(a, 'registrationGeneration'),
};
const update = {
  $unset: { registrationWrite: '' },
  $inc: { registrationGeneration: 1 },
};
```

Выполняется одна `updateOne(filter, update)`. Отсутствие Event проверяется отдельно и безопасно только при непрерывной остановке писателей: CAS одной строки не блокирует вставку в другой коллекции.

**Осиротевший intakePending.** После того же drain и отсутствия всех Event-маркеров проверьте владельца из `p.key`. Удаление допустимо только для raw заготовки из двух полей, с поколением 1, без lease, опубликованных данных и обратных ссылок. Фильтр одной `deleteOne`: `{...exactRow(a), intakePending: p, 'intakePending.key': p.key, 'intakePending.generation': p.generation}`. Нельзя признать документ заготовкой только по наличию поля, публиковать его вручную или восстанавливать из HTTP-запроса.

### 4. Продолжить через действующую службу и проверить исход

Оставьте Bot/отправки и пользовательские записи выключенными. Lifecycle `uncertain` снимайте только после сверки **всех** записей исходной команды, не только registration write. Предпочтителен существующий `resume` на подлинном исходном хосте со свободным PID: он сравнивает полный маркер. При отказе проверки владельца не обходите его. Полная спецификация ручного CAS для этого шага: `{...exactRow(a), lifecycleOperation: a.lifecycleOperation, 'lifecycleOperation.key': a.lifecycleOperation.key, 'lifecycleOperation.generation': a.lifecycleOperation.generation, 'lifecycleOperation.phase': a.lifecycleOperation.phase, 'lifecycleOperation.uncertain': true, ...exactField(a, 'lifecycleGeneration')}`; единственное изменение — `{$unset: {'lifecycleOperation.uncertain': ''}}`. Оно не передаёт владение и не решает проблему чужого хоста; применимо лишь при заранее доказанной возможности штатного продолжения из шага 2.

Запустите один совместимый API с закрытым внешним допуском. `EventRegistrationService` завершает допустимые recovery-проходы, `ApplicationLifecycleService` продолжает исходную фазу и квитанцию, `ApplicationsService.reconcileReceipts()` продолжает редактор/cleanup и подтверждения. Не вызывайте private-методы вручную и не повторяйте пользовательский PATCH/POST с новым ключом. Неизвестные `writeAttempt`/delivery проходят отдельную процедуру ниже; остальные резервы, receipts и бизнес-поля вручную не снимайте.

Проверяйте результат, а не только исчезновение маркера: исходный actor/key/fingerprint и терминальная квитанция либо документированная незавершённая фаза, сохранность истории/handoff, однократность creation/reply, отсутствие нового grant по закрытому ID. Опубликованный intake продолжает прежний `initialNotification`; удалённая заготовка не должна породить заявку/уведомление. Счётчик сверяйте по `countApplicationRegistrations()` со строковыми/ObjectId-ссылками, без intake и отменённого участия. Видимость сама не возвращает участие. Явный restore выполняет служба с текущими вместимостью, политикой и deadline `$$NOW`: оператор не меняет `registrationCancelledAt` и не назначает результат вручную. Для purge отсутствие подтверждает только административный двухобластный preview.

Возвращайте доступ/отправки после сверки связей, исходов и неизвестных выдач действующей процедурой Admin. Снятие технического барьера не превращает `unknown` в `sent` и не разрешает повторную отправку.

### Откат и условия обязательной остановки

Конфликт CAS, неизвестный результат, новый писатель, потеря доказательств drain или несовместимая связь означают остановку с сохранением оставшихся барьеров и изоляции. Не уменьшайте поколения, не вставляйте удалённый intake, не возвращайте старый lease/owner и не восстанавливайте отдельный документ поверх текущей базы: это может вновь разрешить запоздалую запись. После частичного успеха — новая сверка и продолжение от доказанного результата. Снимок нужен для расследования; восстановление всей базы требует отдельного согласованного процесса со сверкой связей и отключёнными отправками.

Откат приложения допустим только на версию, понимающую корзину, отменённую регистрацию, сохранённые ответы и текущие фазы/квитанции (§10 плана). Флаги остаются выключенными, начатые операции ими не отменяются. Нельзя возвращать сборку, которая покажет скрытые заявки или повторит отправки.

**Предел документации:** если исходный хост нельзя вернуть, PID нельзя безопасно освободить и остаётся lifecycle/editor/delivery-команда, нынешние службы не гарантируют завершение. Остановитесь **до первой ручной записи**. Для этого случая нужно отдельное изменение кода: подтверждение остановки владельца и DB drain, принимаемое действующей службой и привязанное к полному снимку, исходному ключу, поколению и связям, с CAS и штатным продолжением той же команды. Оно не должно подменять владельца вручную, выбирать бизнес-исход или вводить TTL. Такого механизма сейчас нет; этот документ его не имитирует.

Локальные проверки из корня API не подключаются к БД и не выводят данные. Импорт операторского модуля не запускает `main` благодаря `require.main === module`. Проверяются синтаксис и доступность BSON API, **не** drain или данные рабочей базы:

```sh
rtk proxy node --check scripts/application-inbox-recovery.js
rtk proxy node -e 'const assert = require("node:assert/strict"); const { BSON } = require("mongodb"); const { describe } = require("./scripts/application-inbox-recovery.js"); const x = { generation: new BSON.Int32(1) }; const y = BSON.EJSON.parse(BSON.EJSON.stringify(x, { relaxed: false }), { relaxed: false }); assert.equal(y.generation._bsontype, "Int32"); assert.deepEqual(describe({}), []); assert.equal(Object.hasOwn({}, "registrationGeneration"), false); console.log("offline checks passed");'
```

## Необратимое удаление

Для `purge` требуются оба флага корзины и удаления, роль Admin, причина, явное подтверждение, версия и перечисленные сервером последствия. Разрешена только видимая новая заявка с доказанным исходом создания без рабочей истории. Попытки записи, неоднозначные ссылки и любые регистрации блокируют удаление. Допуск повторно проверяется под резервом. После каждого эффекта сверяются владелец, поколение и обратные ссылки.

Фазы идут в порядке `reserved → admitted → issues_closed → copies_removed → absence_verified`. Разрешение на уже выданное общее уведомление может остаться у Bot. Закрываются новые выдачи и удаляются только проверенные технические копии события создания. Последней по CAS удаляется заявка. Постоянной квитанции с её содержимым нет. Код 202 означает незавершённую операцию. Если ответ потерян, Admin проверяет `GET /applications/:id/removal-preview`. Только явный `state: absent` подтверждает отсутствие в обеих областях. Ответ 404 обычной карточки недостаточен. Резервные копии, Telegram и другие устройства остаются за пределами гарантии.

## Разбор неопределённого исхода

При штатной остановке Nest выполняет `beforeApplicationShutdown` до закрытия подключений MongoDB. Обработчики останавливают таймеры и ждут текущие проходы восстановления. WebSocket-шлюз закрывает приём новых операций и ждёт уже принятые запросы Bot, в том числе при отказе. Для доверенного Bot, подключившегося в это время, шлюз закрывает транспорт, сохраняя автоматическое переподключение к следующему процессу. В локальной конфигурации PM2 для завершения процесса отведено 30 секунд вместо трёх, поскольку один таймаут сокета регистрации достигает пяти секунд. При большой очереди или зависшем драйвере лимит может исчерпаться. После принудительной остановки проверьте неопределённые операции следующим способом. Проверки редактора и доставки обходят курсор порциями по 100, поэтому пропущенные чужие или неопределённые операции не заслоняют следующие заявки. Для владельца lifecycle с повторно использованным PID на том же хосте требуется подтверждение более раннего запуска. В старых записях его может дать время начала команды. Один возраст записи не разрешает перехват.

1. Задайте `MONGO_URL` и `MONGO_DBNAME` для проверяемой базы. При раздельной аутентификации также задайте `MONGO_INITDB_ROOT_USERNAME` и `MONGO_INITDB_ROOT_PASSWORD`: скрипт использует их вместе с `authSource: admin`, как существующие Mongo-скрипты. Секреты не передавайте в аргументах и не публикуйте. Команда `rtk proxy node scripts/application-inbox-recovery.js list` только читает неопределённые операции видимости, редактора и delivery. Вывод содержит технические идентификаторы, фазу/вид, владельца и для редактора и delivery отпечаток полного BSON-снимка, без команды и данных карточки. Не публикуйте его.
2. Остановите всех писателей, включая API recovery, Bot и прочие клиенты. Докажите остановку исходного владельца и отсутствие выполняющихся/задержанных запросов к MongoDB; одного возраста маркера или завершения процесса недостаточно. Дождитесь завершения серверных записей (drain) и проверьте окончательный исход на primary. Сопоставьте фазу с записями уведомлений, заявкой, связанными объектами и квитанциями. При противоречии или невозможности доказать drain оставьте блокировку. Для персональных выдач предусмотрена отдельная сверка Admin после подтверждения остановки отправителя.
3. Для проверенной операции на исходном хосте выполните `rtk node scripts/application-inbox-recovery.js resume ID SLOT KEY GENERATION PHASE --confirmed-writers-and-db-drained`, подставив значения из списка. При живом или недоступном владельце, изменении операции или несовпадении поколения команда отказывает. Снимается только признак неопределённости. Сам резерв, подтверждённые эффекты и номер поколения остаются в базе.
4. Запустите совместимый процесс. Обработчик повторно подтверждает владельца и продолжает ту же операцию. Проверьте её исход по сохранённым фазам, квитанции и связям. Для удаления используйте административный preview. Не сбрасывайте маркер по таймауту. Отключение флага функции не отменяет уже допущенные команды.

Если результат известен, ошибка освобождения резерва не меняет ответ команды. После сбоя очистки или публикации отказа в резерве сохраняется `cleanup`. В следующем проходе обработчик только снимает резерв (`release`) или повторно публикует сохранённый отказ и снимает резерв (`reject`). Повторной правки заявки нет. При повторном сбое очистки ставится `uncertain`. После сверки и возобновления продолжается только очистка.

До захвата резерва остановленного редактора один сбой чтения допускает повтор в следующем проходе. При повторном сбое чтения у того же владельца или при конфликте квитанции обработчик ставит резерв на сверку. Временная занятость допускает повтор без такой отметки. Если после захвата потеряна связь или возникла необработанная ошибка редактора, у `writeAttempt` в фазе `reserved` может появиться признак `uncertain`. Он останавливает автоматические повторы. Если MongoDB не приняла и запись этого признака, резерв остаётся защищённым, но возможны новые попытки. При повторении `application_editor_outcome_pending` проверьте состояние резерва и доступность записи. До возобновления устраните причину постоянной ошибки. После сверки из шага 2 выполните `rtk proxy node scripts/application-inbox-recovery.js resume ID writeAttempt KEY FINGERPRINT reserved --confirmed-writers-and-db-drained`. Для защиты от смены владельца нужен отпечаток текущего резерва. Номер видимости может совпадать у разных попыток. При отсутствии сведений о владельце инструмент отказывает. Сохраните блокировку до отдельной сверки истории и квитанций. Не повторяйте исходную команду вручную.

Для `deliveryOperation` в шаге 3 используйте `rtk proxy node scripts/application-inbox-recovery.js resume ID deliveryOperation KEY FINGERPRINT KIND --confirmed-writers-and-db-drained`. Отпечаток из `list` связывает подтверждение с полным снимком операции, включая owner/instance/startedAt и command. Изменение снимка между просмотром и запуском или перед финальным CAS означает отказ. Ключи не переиспользуются. Неопределённые delivery-операции автоматически не захватываются и не меняют key/owner; даже найденная запись эффекта не доказывает завершение всех серверных записей. Скрипт снимает только `uncertain`, без удаления барьера и без изменения бизнес-данных.

После drain отсутствие очереди сообщения, claim или notification custom/dispatch допускает освобождение именно этого барьера штатным recovery. Наличие уведомления, в том числе `inactive`, не означает новый grant: dispatch только пересчитывает статус по сохранённым `received`, custom не повторяет изменение. Событие creation/reply завершается по исходному уникальному ключу и сохранённой аудитории. Частичный assignment остаётся `unknown`, сообщение `sending` проходит прежний lease в `unknown`; снятие технического барьера не доказывает доставку и не разрешает повторную отправку. Если восстановитель сам оборвался во время записи, его новый точный барьер вновь требует этой процедуры.

Проверки находятся в `test/applications-lifecycle.e2e-spec.ts` и наборах `test/applications-inbox-*.e2e-spec.ts`. Инструкции по запуску приведены в [контракте API](applications-inbox.md).
