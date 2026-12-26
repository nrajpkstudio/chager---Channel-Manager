import { tenant, demoOrg, pool } from '../packages/db'
import { assign, shift } from '../packages/ari-engine'
import { encrypt } from '../packages/security'
import { randomUUID } from 'node:crypto'
if (process.env.NODE_ENV === 'production') throw Error('Sample data is local only')
// SEED_ORG fills an existing, empty workspace instead of creating the development one.
const target = process.env.SEED_ORG,
  org = target ?? demoOrg
const day = new Date().toISOString().slice(0, 10)
const names = [
  'Amelia Chen',
  'Noah Bennett',
  'Sofia Costa',
  'James Park',
  'Lina Duarte',
  'Elias Brooks',
  'Ravi Patel',
  'Maya Johnson',
  'Leo Martin',
  'Ava Wilson',
  'Luca Rossi',
  'Alice Reed',
  'Omar Haddad',
  'Hazel Walsh',
  'Anna Sol',
  'Isabel Torres',
  'Alex Wong',
  'Iris Zhang',
  'Felix Green',
  'Mila Bell',
  'Hugo Lewis',
  'Nina Ford',
  'Zoe Stone',
  'Julian Ward',
  'Mina Ali',
  'Marta Cruz',
]
const channels = ['Airbnb', 'Booking.com', 'Direct']
const questions = [
  'Is there somewhere to leave our bags before check-in?',
  'We’ll arrive around 7 pm. Is that okay?',
  'Thank you for arranging the airport transfer!',
  'Could we get two extra towels?',
  'Is there a good coffee shop nearby?',
  'What time is checkout tomorrow?',
]
await tenant(org, async (tx) => {
  const exists = (await tx.rows('select id from organizations')).length > 0
  if (target) {
    if (!exists) throw Error('SEED_ORG does not exist')
    if ((await tx.rows('select id from properties limit 1')).length)
      throw Error('SEED_ORG already has properties, so nothing was added')
  } else {
    if (exists) return
    await tx.rows("insert into organizations(id,slug,name) values($1,'shoreline','Shoreline Stays')", [
      org,
    ])
    await tx.rows("insert into organization_members(user_id,role) values('demo','owner')")
  }
  const connections: string[] = []
  for (const name of channels.slice(0, 2)) {
    const credentials = await encrypt({ token: randomUUID() }, org + ':' + name)
    const { id } = await tx.one<{ id: string }>(
      "insert into channel_connections(provider_code,channel_code,encrypted_credentials,kms_key_id) values('mock',$1,$2,$3) returning id",
      [name, credentials, credentials.keyId],
    )
    connections.push(id)
  }
  let idx = 0
  for (const [j, property] of ['Marina House', 'Palm Court', 'The Quays'].entries()) {
    const { id: p } = await tx.one<{ id: string }>(
      "insert into properties(name,city,address,country_code) values($1,'Dubai',$2,'AE') returning id",
      [property, 10 + j + ' Marina Walk'],
    )
    for (let i = 0; i < 5; i++) {
      const num = String((j + 1) * 100 + i + 1),
        title = ['Harbor Suite', 'Studio', 'Garden Loft', 'King Suite', 'Penthouse'][i]
      const { id: t } = await tx.one<{ id: string }>(
        'insert into unit_types(property_id,name) values($1,$2) returning id',
        [p, title],
      )
      await tx.rows('insert into units(unit_type_id,unit_number) values($1,$2)', [t, num])
      const { id: plan } = await tx.one<{ id: string }>(
        "insert into rate_plans(unit_type_id,name,base_price,is_default) values($1,'Flexible',$2,true) returning id",
        [t, [185, 140, 165, 210, 290][i] + j * 15],
      )
      for (const c of connections)
        await tx.rows(
          'insert into channel_mappings(channel_connection_id,unit_type_id,rate_plan_id,external_property_id,external_room_id,external_rate_id) values($1,$2,$3,$4,$5,$6)',
          [c, t, plan, p, t, plan],
        )
      for (const [start, end] of [
        [-4, 0],
        [0, 3],
        [5, 9],
        [12, 15],
        [18, 24],
        [28, 31],
      ].map(([a, b]) => [a + ((i * 3 + j) % 5) - 2, b + ((i * 3 + j) % 5) - 2])) {
        const channel = channels[(idx + Math.floor(idx / 6)) % 3],
          guest = names[idx % names.length]
        const booking = await assign(tx, {
          type: t,
          start: shift(day, start),
          end: shift(day, end),
          guest,
          channel,
          status: 'confirmed',
          amount: (end - start) * ([185, 140, 165, 210, 290][i] + j * 15),
          external: randomUUID(),
          plan,
        })
        if (booking && idx < 30 && start <= 2 && end >= 0 && channel !== 'Direct') {
          await tx.rows(
            "insert into messages(reservation_id,thread_id,message_id,body,sender,status,scheduled_at) values($1,$2,$3,$4,'guest',$5,now()-($6::int*interval '6 minutes'))",
            [
              booking.id,
              randomUUID(),
              randomUUID(),
              questions[(i + j) % questions.length],
              idx < 12 ? 'unread' : 'read',
              idx + 1,
            ],
          )
        }
        idx++
      }
    }
  }
}).finally(() => pool.end())
