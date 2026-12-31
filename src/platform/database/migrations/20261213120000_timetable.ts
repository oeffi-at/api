import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * ADR-0055: Soll-Fahrplan aus GTFS (Wiener Linien, ÖBB).
 *
 * Every import writes a complete *feed version*; `timetable_feeds` points at
 * the active one, and the switch plus the removal of the old version happen
 * in the same transaction (ON DELETE CASCADE removes its rows). Schedules
 * are stored as timed patterns (`timetable_pattern_stops`) shared by many
 * trips instead of one row per stop and trip — for Wiener Linien 267k
 * instead of 8.9 million rows. `shapes.txt` is not stored.
 *
 * Purely additive: no existing table changes.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE timetable_feed_versions (
      id serial PRIMARY KEY,
      feed_key text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      source_url text NOT NULL,
      etag text,
      last_modified text,
      valid_from date,
      valid_to date,
      trip_count integer NOT NULL,
      pattern_count integer NOT NULL,
      stop_count integer NOT NULL,
      linked_stop_count integer NOT NULL DEFAULT 0
    )
  `.execute(db)

  await sql`
    CREATE TABLE timetable_feeds (
      feed_key text PRIMARY KEY,
      provider_id text NOT NULL REFERENCES providers(id),
      active_version_id integer REFERENCES timetable_feed_versions(id) ON DELETE SET NULL,
      last_checked_at timestamptz
    )
  `.execute(db)

  await sql`
    CREATE TABLE timetable_routes (
      version_id integer NOT NULL REFERENCES timetable_feed_versions(id) ON DELETE CASCADE,
      route_id text NOT NULL,
      agency_id text NOT NULL,
      short_name text NOT NULL,
      long_name text NOT NULL,
      route_type smallint NOT NULL,
      PRIMARY KEY (version_id, route_id)
    )
  `.execute(db)

  await sql`
    CREATE TABLE timetable_stops (
      version_id integer NOT NULL REFERENCES timetable_feed_versions(id) ON DELETE CASCADE,
      stop_id text NOT NULL,
      name text NOT NULL,
      station_name text NOT NULL,
      lat double precision NOT NULL,
      lon double precision NOT NULL,
      location_type smallint NOT NULL,
      parent_station text,
      platform_code text,
      PRIMARY KEY (version_id, stop_id)
    )
  `.execute(db)

  await sql`
    CREATE TABLE timetable_pattern_stops (
      version_id integer NOT NULL REFERENCES timetable_feed_versions(id) ON DELETE CASCADE,
      pattern_id integer NOT NULL,
      seq smallint NOT NULL,
      stop_id text NOT NULL,
      arrival_offset integer NOT NULL,
      departure_offset integer NOT NULL,
      pickup_type smallint NOT NULL,
      drop_off_type smallint NOT NULL,
      is_last boolean NOT NULL,
      PRIMARY KEY (version_id, pattern_id, seq)
    )
  `.execute(db)
  await sql`
    CREATE INDEX timetable_pattern_stops_stop_idx ON timetable_pattern_stops (version_id, stop_id)
  `.execute(db)

  await sql`
    CREATE TABLE timetable_trips (
      version_id integer NOT NULL REFERENCES timetable_feed_versions(id) ON DELETE CASCADE,
      trip_id text NOT NULL,
      route_id text NOT NULL,
      service_id text NOT NULL,
      pattern_id integer NOT NULL,
      start_seconds integer NOT NULL,
      headsign text,
      short_name text,
      direction_id smallint,
      PRIMARY KEY (version_id, trip_id)
    )
  `.execute(db)
  await sql`
    CREATE INDEX timetable_trips_pattern_idx ON timetable_trips (version_id, pattern_id, start_seconds)
  `.execute(db)

  await sql`
    CREATE TABLE timetable_services (
      version_id integer NOT NULL REFERENCES timetable_feed_versions(id) ON DELETE CASCADE,
      service_id text NOT NULL,
      weekdays smallint NOT NULL,
      start_date date NOT NULL,
      end_date date NOT NULL
    )
  `.execute(db)
  await sql`
    CREATE INDEX timetable_services_version_idx ON timetable_services (version_id)
  `.execute(db)

  await sql`
    CREATE TABLE timetable_service_dates (
      version_id integer NOT NULL REFERENCES timetable_feed_versions(id) ON DELETE CASCADE,
      service_id text NOT NULL,
      date date NOT NULL,
      exception_type smallint NOT NULL
    )
  `.execute(db)
  await sql`
    CREATE INDEX timetable_service_dates_date_idx ON timetable_service_dates (version_id, date)
  `.execute(db)

  // GTFS stop → Abfahrtsmonitor station (and, for Wiener Linien, platform).
  // No foreign key to monitor_stations: the directory import may retire a
  // station; the link then simply finds nothing until the next import.
  await sql`
    CREATE TABLE timetable_stop_links (
      version_id integer NOT NULL REFERENCES timetable_feed_versions(id) ON DELETE CASCADE,
      stop_id text NOT NULL,
      station_id integer NOT NULL,
      platform_id integer,
      method text NOT NULL,
      distance_m real,
      PRIMARY KEY (version_id, stop_id)
    )
  `.execute(db)
  await sql`
    CREATE INDEX timetable_stop_links_station_idx ON timetable_stop_links (station_id)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS timetable_stop_links`.execute(db)
  await sql`DROP TABLE IF EXISTS timetable_service_dates`.execute(db)
  await sql`DROP TABLE IF EXISTS timetable_services`.execute(db)
  await sql`DROP TABLE IF EXISTS timetable_trips`.execute(db)
  await sql`DROP TABLE IF EXISTS timetable_pattern_stops`.execute(db)
  await sql`DROP TABLE IF EXISTS timetable_stops`.execute(db)
  await sql`DROP TABLE IF EXISTS timetable_routes`.execute(db)
  await sql`DROP TABLE IF EXISTS timetable_feeds`.execute(db)
  await sql`DROP TABLE IF EXISTS timetable_feed_versions`.execute(db)
}
