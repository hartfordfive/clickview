// Package tenant holds clickview's tenant features: alerting, shared views and
// dashboards, the audit log, scheduled reports and the fleet summary.
// They are free and always on; the package name is historical.
//
// Everything is saved through internal/store: JSON files by default, or a
// SQLite or PostgreSQL database (the storage: block of the config).
package tenant
