import { expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import { BOOTSTRAP_SQL } from '../src/bootstrap-sql.ts'

it('upgrades a populated pre-automation Wiki once and protects its manual data', async () => {
  const db = new PGlite({ extensions: { vector } })
  try {
    await db.exec(BOOTSTRAP_SQL.split('ALTER TABLE wiki_topics ADD COLUMN IF NOT EXISTS guide_source')[0]!)
    await db.exec(`
      INSERT INTO users(id,email,display_name,password_hash) VALUES ('u','u@example.org','test','example');
      INSERT INTO wiki_cards(id,user_id,title,file_path,content_hash) VALUES ('c','u','card','c.md','abc');
      INSERT INTO wiki_topics(id,user_id,title,file_path) VALUES ('t','u','topic','t.md');
      INSERT INTO wiki_card_topics(user_id,card_id,topic_id) VALUES ('u','c','t');
    `)
    await db.exec(BOOTSTRAP_SQL)
    await db.exec(BOOTSTRAP_SQL)
    expect((await db.query(`SELECT source,guide_source FROM wiki_card_topics c JOIN wiki_topics t
      ON t.id=c.topic_id AND t.user_id=c.user_id WHERE c.user_id='u'`)).rows).toEqual([{ source: 'manual', guide_source: 'manual' }])
    expect((await db.query("SELECT kind FROM wiki_topic_changes WHERE user_id='u' AND NOT done ORDER BY kind")).rows)
      .toEqual([{ kind: 'card' }, { kind: 'match' }, { kind: 'review' }])
  } finally {
    await db.close()
  }
}, 30_000)
