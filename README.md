# SmartWMS

A mobile-friendly warehouse management application built with Node.js and SQLite, packaged as a single web app.

## Features

- SQLite-backed user authentication
- Default superuser account
- Responsive UI for desktop and mobile devices
- Role-aware dashboard and access controls
- Single-package deployment of backend and frontend in one Node app

## Default login

- Username: superuser
- Password: welcome5 or welcome 5

The app seeds this account automatically on first run with all roles assigned.

## Setup

1. Install dependencies:
   npm install
2. Copy the environment file:
   cp .env.example .env
3. Start the app:
   npm start

The app opens on http://localhost:3000

## Database initialization

The server automatically creates the SQLite database file and the users table on first run.

Manual schema script available in sql/init.sql.
