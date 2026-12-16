// Package pro holds clickview's team features: alerting, shared views and
// dashboards, the audit log, scheduled reports and the fleet summary.
// They are free and always on; the package name is historical.
//
// Everything is saved as small JSON files under pro.data_dir, so clickview
// needs no database of its own. The audit log is one JSON-lines file per day.
package pro
