# Setting up clickview on a real cluster

This guide covers the ClickHouse side: which account clickview should use, what
to grant it, and the one cluster setting that decides whether clickview can see
every node.

```
 browser ──HTTP(S), basic auth──▶ clickview ──HTTP 8123/8443──▶ one ClickHouse node
   (clickview user + role)            │       (ClickHouse account)      │
                                    │                                 │ clusterAllReplicas('prod', system.X)
                                    │                                 ▼
                                    │                     every node of <remote_servers><prod>
                                    ▼
                         /metrics (Prometheus)
```

There are **two** layers of permissions, and a statement must pass both:

| Layer | Who decides | Example |
|---|---|---|
| clickview role (`viewer` / `operator` / `admin`) | `auth:` in clickview's config | a viewer's `DROP TABLE` is refused by clickview with 403 before ClickHouse sees it |
| ClickHouse grants | `GRANT … TO clickview` | an admin's `DROP TABLE` still fails if the ClickHouse account lacks `DROP TABLE` |

The **Who am I** button (top right) shows both, plus a ✓/✗ table of what the
ClickHouse account allows.

## 1. Create a dedicated ClickHouse account

Pick the variant that matches what people may do from clickview. Run it with
`ON CLUSTER` (or in replicated access storage) so the account exists on
every node.

### Viewer (look only)

```sql
CREATE USER clickview_ro ON CLUSTER prod
  IDENTIFIED WITH sha256_password BY '…'
  HOST IP '10.0.0.0/8'                       -- where clickview runs
  SETTINGS readonly = 2;                     -- optional extra safety for a look-only account

GRANT ON CLUSTER prod
  SELECT ON system.*,                        -- every page reads system tables
  SHOW ON *.*,                               -- system.tables/parts/columns only list what you may SHOW
  REMOTE ON *.*                              -- clusterAllReplicas() to read every node
TO clickview_ro;

-- Optional: browse data and run SELECTs in the console
GRANT ON CLUSTER prod SELECT ON *.* TO clickview_ro;
```

Use it with `read_only: true` in clickview's config.

> Use `readonly = 2`, **never `readonly = 1`**: with 1, ClickHouse refuses
> every query setting clickview sends (`default_format`, `max_result_rows`…)
> and nothing works. clickview already sends `readonly=2` with every read
> statement, whatever the account.

### Operator (look + kill + safe maintenance)

Same as the viewer, without `readonly = 2` on the account (it would block
`SYSTEM` commands), plus:

```sql
GRANT ON CLUSTER prod
  KILL QUERY ON *.*,
  SYSTEM FLUSH LOGS, SYSTEM DROP CACHE,
  SYSTEM SYNC REPLICA ON *.*, SYSTEM RESTART REPLICA ON *.*,
  ALTER DELETE, ALTER UPDATE ON *.*          -- KILL MUTATION needs the mutation's privilege
TO clickview_ops;
```

### Admin

Whatever your admins may do, for example:

```sql
GRANT ON CLUSTER prod ALL ON *.* TO clickview_admin;   -- or a narrower list
```

clickview roles still narrow it down per person: an `operator` login on a
cluster configured with this account cannot `DROP` anything.

## 2. Make clusterAllReplicas() work

Most pages read every node at once:

```sql
SELECT displayName() AS node, count() FROM clusterAllReplicas('prod', system.parts) GROUP BY node
```

The node clickview talks to opens a connection to each other node, **using the
credentials in `<remote_servers>`**, not clickview's account:

```xml
<remote_servers>
  <prod>
    <secret>a-long-shared-secret</secret>   <!-- recommended: forwards the initial user -->
    <shard>
      <replica><host>ch1</host><port>9000</port></replica>
      <replica><host>ch2</host><port>9000</port></replica>
    </shard>
    …
```

* With `<secret>` (recommended), the other nodes run the sub-query **as the
  clickview account**, so it must exist on every node with the same grants.
* Without it, they run as the `<user>` of each `<replica>` (`default` if not
  set), and the sub-queries show up under that user on the Running queries page.

clickview picks the cluster automatically: the largest `remote_servers` cluster
that contains the node it is connected to and has more than one host. Set
`remote_cluster: prod` to choose, or `remote_cluster: "-"` to look at the
connected node only. The pill next to the health badge shows which one is used.

## 3. Point clickview at it

```yaml
clusters:
  - name: prod
    urls: [https://ch1.example.com:8443, https://ch2.example.com:8443]
    username: clickview_ops
    password_file: /etc/clickview/prod.password
    remote_cluster: prod
    tls:
      ca_file: /etc/clickview/ca.pem
```

Several URLs give failover: clickview moves to the next one on a connection
error. Credentials are sent as `X-ClickHouse-User` / `X-ClickHouse-Key`
headers, never in the URL.

## 4. Give people logins

```yaml
listen: "0.0.0.0:8080"
auth:
  users:
    - { username: carol, password_file: /etc/clickview/users/carol, role: admin }
    - { username: dave,  password: "${DAVE_PASSWORD}",            role: operator }
    - { username: erin,  password: "${ERIN_PASSWORD}",            role: viewer }
server:
  tls_cert_file: /etc/clickview/tls.crt
  tls_key_file: /etc/clickview/tls.key
```

clickview refuses to listen beyond localhost without an `auth:` block (or
`insecure_allow_no_auth: true` behind an authenticating proxy).

## 5. Prometheus

Enable ClickHouse's own endpoint on every node for the raw counters:

```xml
<prometheus>
  <endpoint>/metrics</endpoint><port>9363</port>
  <metrics>true</metrics><events>true</events><asynchronous_metrics>true</asynchronous_metrics>
</prometheus>
```

and scrape clickview's `/metrics` once for the derived, cluster-wide ones
(oldest query, stuck mutations, parts per partition, unreachable nodes…).
See the README for the full list and alert examples.

## Audit trail

Every statement that is not a plain read is logged with the clickview user,
role, cluster, the first 80 characters of the SQL and the client address:

```
level=INFO msg="audit: write" user=carol role=admin cluster=prod class=write sql="OPTIMIZE TABLE `events`.`clicks` FINAL" remote=10.1.2.3
level=WARN msg="audit: refused" user=erin role=viewer cluster=prod class=operator sql="KILL QUERY WHERE query_id = '…'" remote=10.1.2.9
```

Every query clickview runs carries a `query_id` starting with `clickview-`
(`clickview-ui-…`, `clickview-console-…`, `clickview-poll-…`), so you can find
them in `system.query_log`.
