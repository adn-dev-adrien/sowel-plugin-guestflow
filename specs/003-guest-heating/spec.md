# Spec 003 — Guest heating: « Thermostat voyageur » devices (plugin v0.6.0) and heating orders (recipe `guest-home` v0.3.0)

Status: **validated by Adrien on 2026-12-05** (decisions in the companion specs).
Visual summary: guestFlow `specs/guest-app/guest-app-heating-maquette.html`.
Companion specs: guestFlow `specs/guest-app/guest-app-heating-control.md` (« gF rule n »),
`sowel-recipe-heater-cap/specs/005-guest-thermostat/spec.md` (« HC rule n », the recipe that heats).

## Why

Guests may drive the bedrooms' heating from guestFlow once the house had to pre-heat for their stay
(gF §3.A). As for the lights, guestFlow holds no key: the house pulls the orders, `guest-home` checks
them in code, and only then passes them on. But a light is an equipment `guest-home` can order
directly; heating is owned by `heater-cap`, and one recipe cannot command another. Hence a shared
device per room, published by this plugin, on which `guest-home` writes the guest's wish and
`heater-cap` writes what the room does.

## Plugin `guestflow` v0.6.0

1. **Setting « Thermostats voyageurs »** (`guest_thermostats`, text, optional): one room per line,
   `propertyId: name` (`1: Chambre Nord`). Empty → no device, nothing else changes. A malformed line is
   ignored and logged.
2. **One device per line**, id `thermostat-<propertyId>-<n>` (`n` = its rank among that property's
   lines, so renaming a room keeps its id), named « Thermostat voyageur <name> »:
   - data: `propertyId` (number), `guestMode` (`comfort`|`frost`|empty), `guestSetpoint` (number|empty),
     `guestStay` (ISO arrival|empty), `preheated` (bool), `heating` (bool), `target` (number),
     `cut` (`window`|empty), `ownerMode` (text);
   - orders: `guest_order` (from `guest-home`, JSON `{ mode, setpoint }`) and `thermostat_status`
     (from `heater-cap`, JSON `{ preheated, heating, target, cut, ownerMode }`).
3. **The plugin stores, it decides nothing.** `guest_order` sets `guestMode`, `guestSetpoint` and
   stamps `guestStay` with the arrival of the stay **occupying `propertyId` now** in the stays it holds
   (spec 001); no such stay → the order is refused (`not_occupied`) and nothing is stored.
   `thermostat_status` sets its five values. Any other JSON shape → refused, nothing stored. The last
   values are kept in `dataDir` and restored at start.
4. **Commands** — the long poll accepts commands of `kind: "heating"` (`{ id, propertyId, equipmentId,
   payload: { mode, setpoint }, issuedAt }`) and publishes them on the bridge's `home_command` like a
   light's, with `kind`. The occupancy guard of spec 002 rule 5 applies unchanged. A command without
   `kind` is a light (a guestFlow that predates heating keeps working). No contract version is announced:
   the plugin never calls `/ping`; guestFlow sends heating commands only for `guestHeatable` entries
   (gF §4.3, corrected 2026-12-05).
5. The setting is read at plugin start: a changed list needs a plugin restart. Ids follow the rank of a
   line within its property: **reordering lines moves the stored wish to another room** — the README says
   to append only, and to delete the device in Sowel when a line is removed (its last `preheated` would
   otherwise stay true; `heater-cap` still refuses, but `guest-home` would accept).
6. The « Séjours » devices (spec 001) gain the data `propertyId` (number), so `heater-cap` can check that
   a thermostat and its stays source belong to the same property.

## Recipe `guest-home` v0.3.0

1. **Slot « Chauffages confiés aux voyageurs »** (`heaters`, `type: "equipment", list: true`,
   `crossZone: true`): the action boundary for heating, as « Lumières confiées » is for lights. The
   validation refuses an equipment that is not a « Thermostat voyageur » (`guestMode` data and the
   `guest_order` order).
2. **Catalogue** — each entrusted thermostat is described (type `sensor`, its zone path, its readable
   aliases: `guestMode`, `guestSetpoint`, `preheated`, `heating`, `target`, `cut`, `ownerMode`) with
   `guestHeatable: true`. Its readings then travel as any shared sensor's (send on change).
3. **Heating command** — executed by ordering the thermostat's `guest_order`, only when **all** hold
   (gF rule 4), in this order:
   1. the equipment is on the slot (`not_entrusted`, first, so a refusal tells nothing of unknown ids);
   2. it is a « Thermostat voyageur » (`not_a_thermostat`);
   3. the thermostat's `propertyId` equals the command's (`not_entrusted`) — before any other check, so
      nothing is said about another lodging's opening (added at implementation, 2026-12-05);
   4. `mode` is `comfort` or `frost`; `setpoint` a finite number in [17, 22], multiple of 0.5, required
      with `comfort` (`invalid_command`);
   5. **at least one entrusted thermostat with the same `propertyId` reads `preheated: true`**
      (`not_heating_season`) — the lodging-wide opening of gF rule 1;
   6. issued less than 60 s ago (`too_old`); at most 20 per thermostat per hour (`rate_limited`);
      id not handled in the last hour (already the case for lights).
   The result is reported as for lights. The plugin's `not_occupied` (plugin rule 3) is reported
   `order_failed`.
4. **Series** — for every **selected** `(equipmentId, "temperature")` pair whose equipment is a shared
   sensor **in the same zone as an entrusted thermostat** (the thermostat's equipment lives in its
   room's zone, « Wiring » step 2), at each hour boundary, the 10 last complete hourly means from `ctx.helpers.history`
   (`from: "-11h", aggregation: "1h"`), sent through `home_series` like rain and energy. guestFlow
   selects `temperature` for every room tile and the outdoor block (one selection for readings and
   series), so the zone test is what keeps every other sensor's history in the house (review of
   2026-12-05). The history rate limit (10 reads a minute) is shared with
   the existing series: reads are spread over the round, as today.
5. Nothing else changes: lights, readings, catalogue cadence.

## Worst case

As gF rule 5 / HC « Worst case »: during a stay in which the house had to pre-heat, every entrusted
room at 22 °C or at frost protection until departure. A forged `preheated` would need control of
`heater-cap`'s orders, i.e. of Sowel itself.

## Tests

Plugin: setting parsing (valid, malformed, empty), stable ids, `guest_order` stamping and refusal
without a stay, `thermostat_status` storage, unknown shapes refused, restore from `dataDir`, heating
command published with `kind`, a command without `kind` stays a light.
Recipe: slot validation; catalogue entry with `guestHeatable`; each refusal of rule 3 in order;
lodging-wide opening (another room's `preheated` opens this one; another property's does not);
`guest_order` JSON; temperature series only for selected pairs, 10 buckets, history refusal retried.

## Wiring in Sowel (once, after release)

1. Plugin setting « Thermostats voyageurs »: `1: Chambre Nord`, `1: Chambre Est`, `1: Chambre Sud`,
   `1: Grenier`.
2. One equipment « Capteur » per device, zone of its room, every data and order binding.
3. Each `heater-cap` instance of these rooms: slot « Thermostat voyageur ».
4. `guest-home` instance: slot « Chauffages confiés aux voyageurs » with the four.
5. guestFlow Studio: each room's « Chauffage » and « Nom affiché » (Chambre Marron, Verte, Rose).
