# Sowel Plugin: guestFlow gate keys, stays and home automation

Gives each [guestFlow](https://github.com/adn-dev-adrien/guestFlow) stay its own key to the gate,
using Sowel's **shared access** (spec 181). One stay, one key: created seven days before the
arrival, valid from three hours before check-in to two hours after check-out, and ended by Sowel
with the stay — even if guestFlow or this plugin is down.

guestFlow holds **no credential on the house**. The plugin runs inside Sowel and:

1. reads guestFlow's list of keys to create (every hour, and on the plugin's **Refresh** button);
2. makes each stay the shared access `gf:<reservationId>` on the **default profile** — the owner
   picks the gates there, guestFlow never names one; a cancelled stay is revoked;
3. reports every result back: the code and link for the guest emails, or the failure and its
   reason, which guestFlow shows on its dashboard and pushes to its admins.

## Stays as devices

When guestFlow sends the stay behind each key (contract v3), the plugin also publishes **one device
per property**, source id `property-<propertyId>` (shown with the model `Séjours <propertyName>`;
rename the device in Sowel if you like). Its data, all in the `generic` category:

| Key | Type | Value |
| --- | --- | --- |
| `occupied` | boolean | a stay is in progress now |
| `arrival` | text | ISO-8601 arrival of the current stay, else of the next one, else empty |
| `departure` | text | ISO-8601 departure of the same stay, else empty |
| `propertyId` | number | the property this device stands for (lets `heater-cap` match a thermostat to its stays source) |

- `occupied` flips at the exact arrival and departure instant, on a timer, without waiting for the
  next read.
- Cancelled stays (`revoke`) and refused ones (longer than 31 days, or departure not after arrival)
  are left out. A property that leaves the list keeps its device, free and with empty dates.
- No guest name ever reaches a device.
- The last list read is kept in the plugin's data directory (`deps.dataDir`, written atomically) and
  reloaded at start, so a Sowel restart while guestFlow is down keeps the stays. On a Sowel that
  gives plugins no data directory, they are kept in memory only.
- A key without a `stay`, or with a malformed one, is applied exactly as before and touches no
  device.
- Without shared access in Sowel, stays are still published, and every key is reported back
  `ok: false, error: "shared_access_off"`.

If guestFlow cannot be reached or refuses the signature, or a key cannot be created, a Sowel alarm
is raised once and cleared when it passes. guestFlow alerts on its side when the list has not been
read for three hours.

## Home automation for guests (v0.5.0)

guestFlow's guest app has a « Domotique » page: room temperatures, outdoor weather, rain, the
lodging's electricity, and the lights the owner entrusts to guests. A Sowel API token cannot be
scoped, so guestFlow holds none: **the house calls guestFlow**, on the same channel and with the
same secrets as the gate (no new setting). This plugin only **carries** the traffic; the
[`guest-home` recipe](https://github.com/adn-dev-adrien/sowel-recipe-guest-home) — the only part
allowed to read equipments and send orders — decides and acts. Nothing that decides also actuates.

The plugin publishes one device, source id `home-bridge` (model « Domotique GuestFlow »):

| Key | Kind | Value |
| --- | --- | --- |
| `home_catalog` | order, text | the recipe's catalogue as JSON → `PUT /public/v1/home/catalog` |
| `home_readings` | order, text | readings as JSON → `POST /public/v1/home/readings` |
| `home_series` | order, text | hourly series as JSON → `POST /public/v1/home/series` |
| `home_result` | order, text | a command's verdict `{ id, ok, reason? }` → `POST /public/v1/home/commands/results` |
| `home_selection` | data, text | the `(equipmentId, alias)` pairs guestFlow wants values for, as JSON |
| `home_command` | data, text | the latest guest command, as JSON |
| `home_command_seq` | data, number | +1 per command (seeded on the clock at start, so it only goes up) |

- **Catalogue**: an identical list is not resent within the hour; the last one is resent every
  hour, and at start (it is kept in the data directory). guestFlow's answer is published on
  `home_selection`.
- **Readings and series** are sent as received. A failure is logged and dropped: the next batch
  supersedes it — no queue, no replay of stale values.
- **Commands**: a long poll on `GET /public/v1/home/commands?wait=25`, asked again at once after an
  answer (not before 5 s after an empty one), with a backoff of 5 s doubling to 5 min after an
  error. It runs only while the plugin is started and configured.
- **Occupancy guard**: a command for a property that is not occupied now, according to the stays
  the plugin already holds, is answered `ok: false, reason: "not_occupied"` and never published.
  It guards against a guestFlow bug, not a compromised guestFlow (which sends the stays): the
  recipe's whitelist is the real boundary.
- The plugin **never sends an order to any equipment**.

To wire it: create an equipment from the `home-bridge` device (all its data and orders bound,
aliases left as the keys), then add one `guest-home` recipe bound to it.

## Thermostats voyageurs (v0.6.0)

Les voyageurs peuvent piloter le chauffage de leur chambre depuis l'appli séjour une fois que la maison
a dû préchauffer pour leur séjour. Un chauffage appartient à la recette `heater-cap`, et une recette
n'en commande pas une autre : le plugin publie donc **un appareil « Thermostat voyageur » par chambre**,
sur lequel `guest-home` écrit le souhait du voyageur et `heater-cap` ce que la pièce fait.

Réglage **« Thermostats voyageurs »** (`guest_thermostats`, texte, facultatif) : une chambre par ligne,
`identifiant du logement: nom`, par exemple :

```
1: Chambre Nord
1: Chambre Est
```

Vide, rien n'est créé. Une ligne mal formée est ignorée et journalisée. Les appareils sont relus au
démarrage du plugin : après un changement du réglage, redémarrer le plugin.

**Ajouter les lignes à la fin, jamais en milieu de liste.** L'identifiant suit le rang de la ligne dans son
logement : réordonner les lignes déplace les souhaits stockés d'une chambre à une autre. Pour retirer une
chambre, supprimer aussi son appareil dans Sowel, sinon son dernier état `preheated` reste vrai.

Chaque ligne donne l'appareil `thermostat-<logement>-<rang>` (le rang est la place de la ligne parmi celles
du même logement, à partir de 1 : renommer une chambre ne change pas son identifiant), de modèle
« Thermostat voyageur <nom> ».

| Clé | Type | Valeur |
| --- | --- | --- |
| `propertyId` | donnée, nombre | le logement de la chambre |
| `guestMode` | donnée, texte | `comfort`, `frost` ou vide : ce que le voyageur a demandé |
| `guestSetpoint` | donnée, nombre | la consigne demandée, ou vide |
| `guestStay` | donnée, texte | l'arrivée (ISO) du séjour en cours quand le souhait a été reçu |
| `preheated`, `heating` | donnée, booléen | la maison a préchauffé ; la pièce chauffe |
| `target` | donnée, nombre | la consigne que la pièce vise |
| `cut` | donnée, texte | `window` si le chauffage est coupé par une fenêtre, sinon vide |
| `ownerMode` | donnée, texte | le mode du propriétaire |
| `guest_order` | ordre, texte | `{ "mode": "comfort"\|"frost", "setpoint": 20.5 }`, envoyé par `guest-home` |
| `thermostat_status` | ordre, texte | `{ "preheated", "heating", "target", "cut", "ownerMode" }`, envoyé par `heater-cap` |

- **Le plugin enregistre, il ne décide rien.** Un `guest_order` est **refusé** (`not_occupied`, rien n'est
  enregistré) si aucun séjour n'occupe le logement maintenant ; sinon il est enregistré et daté de
  l'arrivée de ce séjour. Un JSON mal formé, quel que soit l'ordre, est refusé sans rien enregistrer.
- Les dernières valeurs sont gardées dans le dossier de données du plugin et rétablies au démarrage.
- **Commandes de chauffage** : le long poll accepte les commandes `kind: "heating"`
  (`payload: { mode, setpoint }`) et les publie sur `home_command` comme celles d'une lumière, avec
  leur `kind`. La garde d'occupation (`not_occupied`) s'applique de la même façon. Une commande sans
  `kind` est une lumière : le plugin reste compatible avec un guestFlow qui parle encore le contrat 1.
- Câblage dans Sowel : un équipement « Capteur » par appareil (le cœur n'a pas de thermostat sans relais),
  chaque donnée et chaque ordre lié ; puis l'emplacement « Thermostat voyageur » de chaque `heater-cap`
  et l'emplacement « Chauffages confiés aux voyageurs » de `guest-home`.

## Setup

1. In Sowel, turn **Shared access** on (Settings) and set its public address.
2. Install this plugin (Administration → Plugins → personal source
   `adn-dev-adrien/sowel-plugin-guestflow`).
3. Fill its three settings with what guestFlow shows in **Réglages → Intégrations** (admins only):
   guestFlow's address (https), `GATE_API_KEY` and `GATE_SIGNING_SECRET`.
4. In **Shared access → Profiles**, grant the **Default** profile to **guestFlow** and tick the gates
   it opens. Until then every key fails with `unknown_profile`.

## Security

- **Nobody can pose as guestFlow.** Every answer from guestFlow carries
  `X-Gate-Response-Signature` = hex HMAC-SHA256(`GATE_SIGNING_SECRET`,
  `response\n<the request's X-Gate-Signature>\n<sha256 of the answer body>`). An answer that fails
  the check is not used: no key is created, no result is sent, and an alarm is raised. Bound to the
  request's own signature, an old answer replayed is worthless.
- **https only** (plain http only to `localhost`), and redirects are refused: codes and links never
  travel in clear or to another host.
- **A key never lasts more than 31 days**, whatever the list says (`implausible_stay`): it bounds
  what a guestFlow in the wrong hands could ask the house for. A key or stay whose end is not after
  its start is refused too (`invalid_stay`). Keys only open the gates of the
  default profile, chosen by the owner in Sowel.

## Wire contract

Signed with `Authorization: Bearer <GATE_API_KEY>`, `X-Gate-Timestamp` (ms) and
`X-Gate-Signature` = hex HMAC-SHA256 of `METHOD\npath?query\ntimestamp\nsha256(body)`.

- `GET /public/v1/gate/keys` → `{ now, keys: [{ reservationId, action: "create"|"revoke", label, startsAt, endsAt, stay? }] }`,
  with the optional `stay: { propertyId, propertyName, arrival, departure }` (contract v3, ISO-8601
  with offset), and `properties: [{ propertyId, propertyName }]` (contract v4): every property, so one
  with no stay in the coming week keeps its device online, unoccupied
- `POST /public/v1/gate/results` ← `{ results: [{ reservationId, action, ok: true, state, code, url } | { reservationId, action, ok: false, error, message }] }`
- `PUT /public/v1/home/catalog` ← `{ equipments: [{ id, name, zonePath, type, guestSwitchable?, readings: [{ alias, category, unit }] }] }` → `{ selection: [{ equipmentId, alias }] }`
- `POST /public/v1/home/readings` ← `{ readings: [{ equipmentId, alias, value, unit, measuredAt }] }`
- `POST /public/v1/home/series` ← `{ series: [{ equipmentId, alias, buckets: [{ time, value }] }] }` (24 buckets at most)
- `GET /public/v1/home/commands?wait=25` → `{ commands: [{ id, propertyId, equipmentId, value: "on"|"off", issuedAt }] }`,
  and, from contract 2, heating commands `{ id, kind: "heating", propertyId, equipmentId, payload: { mode: "comfort"|"frost", setpoint }, issuedAt }`
  (a command without `kind` is a light)
- `POST /public/v1/home/commands/results` ← `{ results: [{ id, ok, reason? }] }`

## Development

```bash
npm ci
npm run typecheck && npm test && npm run build
```

A `v*` tag builds the release tarball Sowel installs.

## License

AGPL-3.0
