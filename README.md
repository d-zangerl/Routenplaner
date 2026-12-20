# Mehrstopp-Routenplaner (Prototyp)

Web-App (PWA): mehrere Ziele eingeben, die beste Reihenfolge finden lassen und pro Abschnitt
**zu Fuß** oder **mit Öffis** wählen. Jeder Abschnitt lässt sich in Google Maps öffnen.

- Reisezeit-Matrix: Transitous `one-to-many-intermodal` (Fußweg + Öffis je Paar)
- Reihenfolge: Held-Karp (exakt, bis 10 Punkte); Ende offen, fix oder Rundweg
- Abschnitte: Transitous `plan`, zeitlich hintereinander mit echten Fahrplänen
- Karte: Leaflet + OpenStreetMap

Kein Build-Schritt, keine API-Keys. Lokal starten: `python3 -m http.server` und `http://localhost:8000` öffnen.

Daten: [Transitous](https://transitous.org/sources/) (nur nicht-kommerzielle Nutzung), Karte © OpenStreetMap-Mitwirkende.
