CREATE TABLE today_todos (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
  added_at TEXT NOT NULL,
  PRIMARY KEY (user_id, goal_id)
);

CREATE INDEX idx_today_todos_user_sort ON today_todos(user_id, sort_order);
