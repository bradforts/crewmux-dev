# DB

```collection
name: users
fields:
  _id: objectId!
  name: string!
  email: string!
  taskCount: int
```

```collection
name: tasks
fields:
  _id: objectId!
  title: string!
  assigneeId: ref(users)! onDelete=restrict
  tags: string[]
  ownerId: ref(ghosts)
  createdAt: date! default=now
indexes:
  - { keys: { assigneeId: 1 } }
```
