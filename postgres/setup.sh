#!/bin/sh
# Gives each service its own database and role on the shared PostgreSQL server, run at every start:
# what exists is kept, what is missing is created, and each role's password is set to the one given.
#
# DATABASES lists "name:password" pairs, space-separated; each name is both the role and the
# database it owns. A role reaches its own database only: connecting is revoked from everyone else.
# When /setup.d/NAME.sql exists, it is then run on that database, as the superuser.
set -eu

for entry in $DATABASES; do
    name=${entry%%:*}
    password=${entry#*:}
    case $name in
        '' | *[!a-z0-9_]*)
            echo "postgres-setup: '$name' is not a database name (a-z, 0-9 and _ only)" >&2
            exit 1
            ;;
    esac
    if [ "$password" = "$entry" ] || [ -z "$password" ]; then
        echo "postgres-setup: no password given for '$name' (expected name:password)" >&2
        exit 1
    fi

    # The name is checked above; the password goes through a psql variable, quoted by psql.
    psql --quiet --no-psqlrc --set ON_ERROR_STOP=1 --set name="$name" --set password="$password" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN', :'name')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'name') \gexec
SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', :'name', :'password') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'name', :'name')
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'name') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'name') \gexec
SQL
    if [ -f "/setup.d/$name.sql" ]; then
        psql --quiet --no-psqlrc --set ON_ERROR_STOP=1 --dbname "$name" --file "/setup.d/$name.sql"
    fi
    echo "postgres-setup: database '$name' ready"
done
