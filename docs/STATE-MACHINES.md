# Maszyny stanów

Każdy cykl życia zapisany w kolumnie ma jedno źródło prawdy: [`src/states.js`](../src/states.js). Moduł jest czysty (bez I/O), więc korzystają z niego serwer, skrypty i testy. Ograniczenia `CHECK` w `src/db.js` są generowane z tych samych list, a `test/states.test.js` zawodzi, gdy kod i graf się rozjadą.

Przy zmianie statusu: najpierw dopisz przejście w `src/states.js`, potem użyj `can` / `assert` / `sources`. Nie dopisuj nowych porównań `status === '…'` w handlerach.

| Maszyna | Stany | Kto zmienia | Gdzie |
| --- | --- | --- | --- |
| Zbiórka (`campaigns.status`) | `draft` ⇄ `pending` → `published`; `pending` → `rejected`; dowolny otwarty → `closed` | organizator (zapis, zamknięcie), operator (publikacja, odrzucenie), zawieszenie organizatora | `app.js`: `saveCampaign`, `moveCampaign` |
| Organizator (`users.verification_status`) | `unsubmitted` → `pending` → `verified`; `rejected` z każdego; `rejected` → `pending` | organizator (zgłoszenie), operator (decyzja) | `app.js`: `/panel/weryfikacja`, `/admin/organizator/:id` |
| Wpłata (`donations.status`) | `pending` → `confirmed` (bez powrotu) | tylko podpisane powiadomienie bankowe | `bank.js`: `ingestAuthenticatedMail` |
| Wiadomość bankowa (`bank_messages.status`) | `matched`, `verification`, `ignored`, `quarantined`, `rejected` — rozstrzygane raz, przy odbiorze; tylko `quarantined` można ponowić | `bank.js`, `bank-quarantine.js`, `scripts/reprocess-bank-mail.js` | `states.js`: `BANK_RETAINED`, `BANK_OWNER_VISIBLE_REASONS` |
| Wiadomość push (`push_outbox`) | kolejka → (ponowienia z odstępem)* → usunięta; subskrypcja znika po `gone` | serwer | `push.js`: `deliveryPlan`, `flush` (bezczynny → pracuje → ponów) |
| Klucze push | `unloaded` → `ready` \| `failed` (błąd jest ostateczny dla procesu) | serwer | `push.js`: `createPush` |
| Odpytywanie z przeglądarki | `waiting` → `checking` → `waiting`; `suspended` (bfcache); `done` | strona | `public/app.js`: `createPoller` |

## Pochodne i niejawne stany, które celowo zostały w kodzie

Wynikają z danych (czas, obecność wiersza), więc nie mają kolumny `status`; nie ma tu czego osobno przechowywać:

- **Dostęp do panelu**: brak sesji → wyzwanie 2FA (`mfa_challenges`, 5 min) → sesja z `mfa_verified`; operator bez 2FA jest przekierowywany do `/panel/bezpieczenstwo`. Składany w middleware w `app.js`.
- **Konfiguracja 2FA**: brak → rejestracja (`mfa_enrollments`, 10 min, związana z sesją) → włączona (`users.mfa_secret`).
- **Kod mObywatel**: brak → pokazany (3 min lub do wygaśnięcia kodu) → usunięty; czyszczony przy odczycie i w `retention.js`.
- **Tokeny** (`tokens`): e-mail `verify` i `reset` — ważne do `expires_at`, zużywane w transakcji.
- **Kolejka klasyfikacji poczty bankowej**: drabinka `if/else` w `ingestAuthenticatedMail` — pierwsza pasująca przyczyna wygrywa; kolejność jest częścią kontraktu.

Kroki weryfikacji organizatora w stanie `pending` (e-mail, powiadomienie testowe, potwierdzenie telefoniczne) opisuje `verificationBlockers(user)`; to ono mówi operatorowi, czego jeszcze brakuje.
