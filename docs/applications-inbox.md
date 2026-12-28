# Входящие заявки

Команды защищены серверными флагами. Отключение запрещает новые операции, начатые команды и фоновые сверки продолжаются. [Видимость и восстановление](applications-inbox-lifecycle.md) описаны отдельно.

## Контракт для Web и совместной проверки

- `GET /applications/capabilities`: Admin/Editor; `{quickStatus,trashRead,trashWrite,purge,restoreRegistration}`. Только строка `true` включает соответствующую настройку. `trashRead` доступен Admin независимо от флагов. Настройки: `APPLICATION_QUICK_STATUS_ENABLED`, `APPLICATION_TRASH_ENABLED`, `APPLICATION_PURGE_ENABLED`, `APPLICATION_REGISTRATION_RESTORE_ENABLED`. Все по умолчанию выключены; последние две требуют включённой корзины.
- Список, деталь и handoff-summary содержат `statusControl={version,options:[{status,allowed,effects,reasons}]}`. В списке и карточке корзины у всех пяти вариантов `allowed: false` и причина `application_trashed`, включая случай с включённым быстрым статусом. После восстановления доступность вычисляется заново. Пять статусов; effects — отсортированные `{code,count?}` без связанных персональных данных. Маркер непрозрачен, привязан к ID/назначению и подписан серверным ключом; клиент только возвращает его. Статус, handoff, edit/coordinator/visibility/reply revisions входят в версию. Получение списка не добавляет запросов на каждую строку.
- `PATCH /applications/:id`: quick принимает ровно `{mode:'quick_status',status,operationId,expectedVersion}`. UUID и непустая версия до 2048 символов обязательны; смешение со старой формой даёт 400. Успех — `{operationId,applicationId,action:'quick_status',state:'completed'}`. Это квитанция, после неё нужен GET. Неопределённый исход проверяется неизменным повтором того же ключа.
- Старый PATCH сохраняет прежний ответ карточки, добавление заметок и R34: при потере CAS перечитывает фактические задачи. Изменение visibilityRevision прерывает старую команду даже после hide/restore. Повтор с ключом не снимает новые задачи после повторного открытия.
- Текущая видимость проверяется до квитанции; скрытый/отсутствующий источник даёт `404 application_not_found`. Изменение версии — `409 application_version_conflict`, параметров/ID под прежним ключом — `409 application_operation_conflict`, чужая операция — `409 application_busy`, выключенная новая команда — `403 application_feature_disabled`. Старые завершённые квитанции читаются по прежнему алгоритму ключа. Принятые команды продолжаются после выключения quick-флага.
- Список/деталь/summary/count/capabilities/PATCH имеют `Cache-Control: private, no-store`. Обычные выборки исключают trash и intakePending до сортировки, offset/limit и count. Порядок списка: createdAt desc, _id desc. Отсутствующие новые revisions логически равны нулю.

## Создание, история и чтение

`application-inbox-policy.ts` экспортирует `publishedApplication`, `inboxApplication`, `unownedApplication`, `statusEffects`, `statusControl` и типы эффектов/резервов. Нет глобального middleware-фильтра Mongoose: каждый новый читатель должен явно выбрать свой источник, особенно reply-source, linked therapy и recovery.

Оба публичных входа публикуют заявку из заготовки с сохранёнными `creationProtocolVersion: 1` и `initialNotification.state: pending`. Старую заявку без доказуемой истории можно переместить в корзину при безопасных связях. Окончательное удаление ей недоступно.

Редактор сначала проверяет полную команду и занимает writeAttempt атомарным сравнением исходного снимка. До первой записи ApplicationEditorOperation родитель уже зарезервирован. Квитанция сразу содержит applicationId, actorId, operationId, action и fingerprint; индекс applicationId не зависит от наличия result. Финальная запись снова сравнивает данные и владельца/поколение, атомарно передаёт владение в activeSave/reservation и снимает writeAttempt. Затем передача специалисту завершается до публикации квитанции и снятия activeSave. Startup/таймер продолжают сохранённую команду по прежнему ключу; таймер не снимает чужую защиту. Старый PATCH без пользовательского ключа получает внутренний ключ восстановления, но это не обещание идемпотентности нового HTTP-повтора.

`publicApplicationDto` собирает ответ из снимка сразу после публикации, до уведомления. Допустимы только прежние поля: _id, domainId, formType, source(entityType/entityId/скалярные UTM), applicant(name/contacts/preferredContact), schema-owned payload, status, notes, schemaVersion, createdAt, updatedAt, __v. Вложенные contacts/preferredContact/notes отбираются явно. Новые поля формы с объектами требуют явного рекурсивного контракта; нельзя возвращать документ или поздний admin GET. Внутренние поля могут присутствовать в MongoDB и не должны появляться в HTTP.

## Отказы и повторы

Исчерпание повторов занятого Event для внутренних команд возвращает `409 application_busy`, `retryable: true`. Для публичного приёма заявки это `503 Service Unavailable` без `code` и `retryable`, до публикации заявки. Собственный резерв редактора без эффектов снимается по ключу, поколению и токену; отклонённая команда не применяется позднее recovery, включая восстановленную команду без пользовательского ключа. Неопределённая запись остаётся защищённой. Терминальный отказ, включая `application_assignments_disabled`, сохраняется под исходным ключом с исходным HTTP-статусом. Для старой квитанции без статуса остаётся 409. У терминального отказа `retryable: false`, в том числе для 503 при отключённых назначениях. Новое действие после устранения причины требует нового `operationId`. Если перехват сохранённой команды временно запрещён резервом регистрации или другой операции, ответ остаётся `409 application_busy` с `retryable: true` и повторять нужно тот же ключ.

Ссылки на заявки в пользовательских уведомлениях учитываются в заголовке, тексте и Telegram-сущностях. Для `url` учитывается указанный диапазон текста, в том числе адрес с доменом без схемы. Для системных уведомлений о создании и ответе формат и адрес кнопки сверяются с шаблоном. В таком сообщении ссылка в имени заявителя или названии программы не связывает заявки. Явные адреса сущностей и заголовок проверяются всегда. Неоднозначные старые ссылки блокируют окончательное удаление без присвоения прав на удаление самой рассылки.

Создание/изменение пользовательского уведомления требует всех родителей во входящих и delivery-fence в порядке ID. Отсутствие (включая после purge), корзина и `intakePending` дают `404 application_not_found`. Проигранный захват, включая удаление между чтением и fence, даёт `409 application_busy`, `retryable: true`, без записи уведомления. Изменение уже связанного уведомления также проверяет сохранённые ссылки. `addReceived` возвращает boolean `false` при busy, скрытом родителе и `dispatchClosed`. Только исторический polling допускает отсутствующего родителя без закрытия выдачи. Условная запись получателя повторно проверяет `dispatchClosed`; уже выданная отправка и общая история сохраняются.

На исторических записях условие редактора сравнивает исходные BSON-значения и порядок полей без преобразования строки в ObjectId. Заметка и смена рабочего статуса разрешены при неоднозначной старой регистрации, пока контекст участия не меняется. Изменение самой неоднозначной связи по-прежнему запрещено.

При перемещении доказанно связанная рассылка получает статус `inactive`. Редактирование и возврат заявки не открывают её заново. Неоднозначную историческую ссылку нельзя использовать для удаления или закрытия чужого уведомления. Упоминание ID обычным текстом само по себе не создаёт ссылку.

Для закрытой рассылки Admin видит в `GET /notifications` поле `deliveryRestriction` со значениями `code: application_dispatch_closed` и `canResume: false`. Editor и Bot не получают этот признак. Попытка активировать такую рассылку через сервис обновления завершается до записи с `409 application_dispatch_closed`, `retryable: false`. Для отдельной отправки используйте `POST /notifications`.

Единица разрешения в Bot — целое сообщение по `notificationId` и получатель. Если один текст содержит ссылки на А и Б, отправить его «только по Б» означало бы отправить также данные А. До перемещения А подтверждение `stop_service_issues` учитывает и эту рассылку. После подтверждения по старому ID запрещены все новые выдачи, в том числе при восстановлении А. Это решение §5.4 п. 3–4 плана и строки «Общее служебное уведомление» в OpenSpec design. В истории остаётся `inactive`. Отдельные уведомления только по Б работают как прежде. Для новой отправки по Б составьте отдельный текст без данных А через обычное создание уведомления. Новый ID не принимает разрешения от старой рассылки. Историческая ссылка без подтверждённой связи препятствует удалению, но не разрешает закрыть чужую рассылку.

Неизвестная персональная выдача блокирует повтор той же обязанности и ревизии. При проверке кандидатов и перед выдачей сохраняется доступность других обязанностей и новых ревизий, в том числе при выключенной корзине. Для перемещения и удаления требуется сверить все выдачи с неизвестным результатом.

## Локальные проверки

- Используйте выделенный MongoDB standalone. Для e2e нужен `MONGO_TEST_URL` с loopback-адресом и именем базы, оканчивающимся на `_test`. Новые наборы создают временные базы. Остальные тесты могут очищать указанную базу. Для unit задайте отдельный `MONGODB_ROUTING_TEST_URI`. Для Jest с драйвером MongoDB нужен `NODE_OPTIONS=--experimental-vm-modules`.
- Выполните `rtk npm test -- --runInBand`, `rtk npm run test:e2e -- --runInBand` и `rtk npm run build`. Для совместной проверки Bot нужна отдельная база сессий.
- `test/applications-inbox-http.e2e-spec.ts` проверяет обе формы публичного POST, 43 исходных снимка V1–V3, права и повтор команды. Не обновляйте снимки автоматически при добавлении внутренних полей.
- `test/applications-inbox-indexes.e2e-spec.ts` проверяет планы запросов через explain без hint на выборках от 5 000 документов в каждой из шести коллекций. Для фоновых обработчиков проверяются те же запросы, что используются в сервисах, включая сортировку, отбор записей и переход между страницами. Обратный поиск обращений учитывает ObjectId и старые строковые ссылки. Уникальность ObjectId продолжает обеспечивать частичный индекс `source_application_unique`. Проверяются страница списка, фильтр статуса, счётчик, корзина, участие, очереди, обратные ссылки, обход `Application.registrationWrite` и поиск Event по `registrationOperation.applicationId`. Два последних запроса используют разреженные индексы общих Mongoose-схем; выделенное подключение само индексы не создаёт. В смешанном хранилище поиск старых ссылок по URL и тексту уведомлений требует дополнительного чтения. Не удаляйте неоднозначные копии.
- Перед выпуском проверьте дубли и готовность уникальных индексов входящих, выдач, первичных уведомлений и ответов, передачи и квитанций. Остановите прежние версии писателей, в том числе фоновые процессы. Проверьте команды на восстановленном снимке с отключёнными отправками. При откате сохраните поддержку скрытых записей и восстановления после сбоев.


## Preflight индексов до смены бинарника

Запуск намеренно **fail-closed**. `RegistrationConnection.onModuleInit()`
ожидает `assertReady()` до запуска фоновых обработчиков. Первая обработка
очереди сообщений и запуск таймера выполняются в `onApplicationBootstrap()`,
после успешной инициализации всех модулей. Повторные проверки используют
тот же результат `assertReady()`. На основном соединении сначала
выполняются `Application.init()` и `DomainEvent.init()`; при включённом `autoIndex`
они строят **все** индексы обеих схем, включая старые. Только затем через
`listIndexes` проверяются два recovery-индекса. Ошибка имени/опций любого старого
индекса, ошибка уникальности или отсутствие recovery-индекса прерывает bootstrap
всего API, даже при выключенных inbox-флагах. Это не ошибка, которую можно
перевести в warning. Выделенное соединение имеет `autoIndex:false` и
`autoCreate:false` и ничего не исправляет. Не использовать `syncIndexes`,
автоматическое удаление/переименование индексов, подавление E11000 или выключение
`autoIndex` как обход конфликта. При внешнем построении индексов `autoIndex:false`
само по себе не доказывает полноту каталога: обязательна полная сверка ниже.

### Точный случай develop → inbox

Сравнены `src/events/schemas/domain-event.schema.ts` в develop и текущая схема:
в develop последовательно объявлены два `{domainId:1,startAt:1}` с фильтрами
`{status:'planned'}` и `{status:'registration_open'}`, без явных имён. Оба получают
`domainId_1_startAt_1`; второе объявление может конфликтовать с первым. Наличие
работающего старого API поэтому не доказывает, что старый каталог достроен.
Текущая схема оставляет имя первого и задаёт второму
`domain_start_registration_open`. Ожидаемый каталог:

| Коллекция / имя | Ключ (порядок значим) | Опции сверх стандартных |
| --- | --- | --- |
| events / domainId_1_startAt_1 | `{domainId:1,startAt:1}` | `partialFilterExpression:{status:'planned'}` |
| events / domain_start_registration_open | `{domainId:1,startAt:1}` | `partialFilterExpression:{status:'registration_open'}` |
| events / registrationOperation.startedAt_1 | `{'registrationOperation.startedAt':1}` | `partialFilterExpression:{registrationOperation:{$exists:true}}` |
| applications / intakePending.startedAt_1 | `{'intakePending.startedAt':1}` | `partialFilterExpression:{intakePending:{$exists:true}}` |

Все четыре — не unique и не sparse. Legacy default-имя с `planned` сохраняется;
новый именованный индекс должен построиться рядом. Default-имя без фильтра либо
с `registration_open`, эквивалентный индекс под другим именем или другое
содержимое нового имени требуют отдельного разбора **до** замены бинарника.
Не считать одинаковые ключи доказательством совместимости и не удалять старый
индекс автоматически. Индексы Application из develop сохранены; новые добавлены.
Однако ручной исторический каталог Application тоже может отличаться от схемы,
например отсутствием `sparse:true` у `activeSave_1`.

### 1. Зафиксировать среду и полный ожидаемый каталог

До переключения сохранить версии старого и нового артефактов, lockfile,
Node/Mongoose/драйвера, фактический MongoDB `buildInfo.version`, FCV
(`getParameter:1, featureCompatibilityVersion:1`), топологию (`hello`), имя БД,
параметры обоих соединений и `autoIndex`/`autoCreate`. Секреты не записывать.
Сохранить `listCollections` с options (особенно collation), **полный** `listIndexes`
каждой затронутой коллекции, включая `v`, `name`, порядок `key`, `unique`, `sparse`,
`partialFilterExpression`, `collation`, `hidden`, `expireAfterSeconds` и прочие
опции. Это чтение; не запускать новый API на живой базе ради инвентаризации.
Отсутствующая коллекция — отдельный факт, а не пустой успешно проверенный каталог.

Манифест генерировать из точного выпускаемого исходника, без подключения и
импорта AppModule. Следующая команда только читает схемы и пишет локальный JSON;
запускать из корня dom-api с теми же переменными конфигурации схем, что у выпуска:

```sh
rtk proxy node -r ts-node/register -r tsconfig-paths/register > /tmp/inbox-index-manifest.json <<'JS'
require('reflect-metadata');
const definitions = [
  ['applications', './src/applications/schemas/application.schema', 'applicationSchema'],
  ['events', './src/events/schemas/domain-event.schema', 'domainEventSchema'],
  ['applicationeditoroperations', './src/applications/schemas/application-editor-operation.schema', 'applicationEditorOperationSchema'],
  ['applicationassignmentdeliveries', './src/applications/schemas/application-assignment-delivery.schema', 'applicationAssignmentDeliverySchema'],
  ['application_messages', './src/applications/schemas/application-message.schema', 'applicationMessageSchema'],
  ['notifications', './src/notifications/schemas/notification.schema', 'schemaNotification'],
  ['therapyrequests', './src/therapy-requests/schemas/therapy-request.schema', 'schemaTherapyRequest'],
];
const manifest = definitions.map(([collection, path, exported]) => ({
  collection,
  indexes: require(path)[exported].indexes().map(([key, options]) => ({
    key,
    ...options,
    name: options.name || Object.entries(key).map(([k, v]) => `${k}_${v}`).join('_'),
  })),
}));
console.log(JSON.stringify(manifest, null, 2));
JS
```

`Schema.indexes()` включает и индексы полей/вложенных схем. `_id_` создаётся
MongoDB отдельно: включить его в фактическую сверку каждой коллекции. Этот
манифест охватывает заявки, события, квитанции, выдачи, переписку, уведомления и
передачу в therapyrequests; он не заменяет инвентаризацию остальных моделей API.
Убедиться, что имена коллекций совпадают с фактической конфигурацией выпуска.
Не сокращать проверку до четырёх строк таблицы или двух recovery-индексов.

### 2. Проверить дубли и типы, не исправляя данные

Снять согласованный снимок и восстановить в отдельный закрытый MongoDB с
отключёнными Bot, HTTP-трафиком и отправками. Не использовать подключения живой
базы в тестах. Для каждого `unique:true` в манифесте проверить точный набор
документов с его `partialFilterExpression`, исходные BSON-типы и collation.
В текущих схемах это:

| Коллекция | Уникальный ключ | Область проверки |
| --- | --- | --- |
| events | `{domainId:1,slug:1}` | Все документы, включая отсутствующие/null поля |
| application_messages | `{clientMessageId:1}` | `{clientMessageId:{$type:'string'}}` |
| application_messages | `{telegramIdentityId:1,telegramMessageId:1,direction:1}` | `{telegramMessageId:{$type:'number'}}` |
| notifications | `{'applicationEvent.kind':1,'applicationEvent.eventId':1}` | `{'applicationEvent.version':1}` |
| therapyrequests | `{sourceApplicationId:1}` | `{sourceApplicationId:{$type:'objectId'}}` |

У заявок, квитанций и выдач уникальность ID обеспечивается `_id_`; отдельного
нового unique-индекса на Application нет. Не добавлять его для «исправления»
истории. Проверять `_id_` также при восстановлении снимка. Не приводить строки к
ObjectId, не удалять дубли, квитанции, выдачи или исторические сообщения.

Read-only проверка всех unique-определений манифеста в mongosh на копии
(выбрать восстановленную БД, манифест доступен локально):

```js
const manifest = JSON.parse(require('fs').readFileSync('/tmp/inbox-index-manifest.json', 'utf8'));
let blocked = false;
for (const {collection, indexes} of manifest) {
  if (!db.getCollectionInfos({name: collection}).length) {
    printjson({collection, missingCollection: true});
    continue; // нет документов; создание и проверка каталога обязательны на шаге 3
  }
  for (const index of indexes.filter(i => i.unique)) {
    const fields = Object.keys(index.key);
    const match = index.partialFilterExpression || {};
    const options = {allowDiskUse: true};
    if (index.collation) options.collation = index.collation;
    // При отсутствии явной collation используется настройка коллекции.
    const arrays = db.getCollection(collection).aggregate([
      {$match: match},
      {$match: {$expr: {$or: fields.map(f => ({$eq: [{$type: '$' + f}, 'array']}))}}},
      {$count: 'n'}
    ], options).toArray()[0]?.n || 0;
    if (arrays) {
      printjson({collection, index: index.name, arrayDocuments: arrays});
      blocked = true;
      continue;
    }
    const key = Object.fromEntries(fields.map((f, i) => ['k' + i, {$ifNull: ['$' + f, null]}]));
    const duplicates = db.getCollection(collection).aggregate([
      {$match: match},
      {$group: {_id: key, n: {$sum: 1}}},
      {$match: {n: {$gt: 1}}},
      {$count: 'n'}
    ], options).toArray()[0]?.n || 0;
    printjson({collection, index: index.name, duplicateGroups: duplicates});
    blocked ||= duplicates > 0;
  }
}
if (blocked) throw new Error('Index preflight blocked; no data was changed');
```

Проверка применяет точный partial filter до группировки и все поля составного
ключа, не печатает значения ключей. Отсутствие и null скалярных полей сводятся к
null; строка и ObjectId остаются разными. Массивы блокируют проверку: простой
`$group` не доказывает уникальность multikey, не добавлять `$unwind` вслепую.
Дополнительно сверить распределение BSON-типов полей ключа с ожидаемой схемой:
исторические типы не исправляются автоматически. Дубли или неподдерживаемые
типы требуют отдельного решения по данным. Итоговое доказательство уникальности
— успешное построение точных unique-индексов на копии, не один лишь агрегат.

### 3. Сверить и построить на копии

Для каждого индекса манифеста сопоставить **имя + упорядоченный ключ + опции** с
каталогом. Отдельно найти тот же ключ/фильтр под другим именем. Сравнить unique,
sparse, partial filter (не заменять `$exists` на `$ne:null`), collation, hidden,
TTL и `v`. Отсутствующие boolean-опции можно нормализовать к false; отсутствие
collation означает наследование настройки коллекции, а не безусловно `simple`.
Серверные поля (`ns`, версия формата `v`) и устаревший `background` учитывать
отдельно от прикладного определения; не переносить их вслепую между версиями.
Невидимый (`hidden`) recovery-индекс не считать пригодным для планов запросов.
Неизвестные опции и дополнительные индексы записать и разобрать, не удалять.

На восстановленной копии с **той же версией MongoDB, FCV и настройками коллекций**
построить каждый индекс точным `createIndex(key, options)` из манифеста, затем
повторить `listIndexes`. Не использовать `syncIndexes`. При конфликте остановить
проверку: существующий индекс не переименовывается через `createIndex`.
Не обещать совместимость только по major-версии MongoDB: совместное построение
двух partial-индексов с одним key, поддержка выражений partial filter, правила
эквивалентных индексов и collation должны быть подтверждены на фактическом
version/FCV. При обновлении MongoDB отдельно повторить на целевой версии.
Ошибка опций, ограничения версии или E11000 — блокер, а не допустимое предупреждение.

После успешного построения запустить новый бинарник на копии с выключенными
новыми командами и отправками; проверить завершение bootstrap и планы запросов.
На **отдельной синтетической** базе выполнить regression-набор:

```sh
rtk proxy env NODE_OPTIONS=--experimental-vm-modules npm run test:e2e -- --runInBand --runTestsByPath test/applications-inbox-indexes.e2e-spec.ts
```

`MONGO_TEST_URL` заранее должен указывать только на разрешённый loopback standalone
с суффиксом `_test`. Набор создаёт и удаляет собственные временные базы. Он
проверяет настоящий Nest bootstrap EventRegistrationService: legacy default-named
`planned` и новый именованный `registration_open` строятся вместе; конфликт
legacy Event/Application и E11000 прерывают init; отсутствие **каждого** recovery-
индекса при `autoIndex:false` тоже прерывает init. Это проверка startup-пути
регистраций, не замена полному запуску API на восстановленном снимке. Пропуск
теста или отсутствие MongoDB не считаются успешным preflight.

### 4. Допуск к переключению

Перед заменой бинарника остановить старых писателей и фоновые процессы,
зафиксировать отсутствие новых записей и повторить инвентаризацию/проверку
уникальности на финальном согласованном снимке. Сверить, что живой каталог не
изменился с момента инвентаризации. Если обязательные индексы отсутствуют или
несовместимы, **бинарник не переключать**. Подготовка живого каталога — отдельная
согласованная операция оператора с резервной копией и проверенным на копии
планом; этот preflight не разрешает и не выполняет изменений живой БД.
После такой операции до переключения получить read-only подтверждение полного
совпадения каталога и повторить проверку дублей при остановленных писателях.
Не полагаться на первое `model.init()` нового production-процесса как на миграцию.

Результат допуска содержит версии/FCV, манифест, каталог до/после на копии,
нулевые счётчики дублей, успешные построения и startup/regression результаты,
финальную read-only сверку живого каталога и список разобранных отличий.
Старое ревью или тест пустой базы этих доказательств не заменяют. При отказе
bootstrap сохранить причину и исправить подготовку; не ослаблять gate.
