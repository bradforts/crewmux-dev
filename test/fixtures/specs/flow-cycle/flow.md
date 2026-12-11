# Flow

Prose before. ข้อความภาษาไทยอยู่ตรงนี้ ไม่ต้องอ่าน

```step
id: create-task
uses: [createTask]
```

```step
id: assign-task
after: [create-task]
uses: [listTasks]
```

```step
id: remove-user
after: [assign-task]
uses: [deleteUser]
```

```api
id: createTask
method: POST
path: /api/tasks
collection: tasks
op: create
request:  { title: string!, assigneeId: ref(users)!, tags: string[] }
response: { _id: objectId, title: string, assigneeName: joined(users.name) }
sideEffects:
  - { collection: users, op: update, fields: [taskCount] }
```

```api
id: listTasks
method: GET
path: /api/tasks
collection: tasks
op: list
query: { assigneeId: ref(users) }
response: { _id: objectId, title: string }
```

```api
id: deleteUser
method: DELETE
path: /api/users/:id
collection: users
op: delete
params: { _id: objectId! }
```

## API summary

| id | method | path |
|---|---|---|
| createTask | POST | /api/tasks |
| listTasks | GET | /api/tasks |
| deleteUser | DELETE | /api/users/:id |

```step
id: loop-a
after: [create-task, loop-b]
uses: [listTasks]
```

```step
id: loop-b
after: [loop-a]
uses: [listTasks]
```
