# Powiadomienia Alior Banku

## Model

Wpłata jest **przelewem na telefon BLIK**, bezpośrednio do organizatora. BezReszty generuje unikalny, losowy kod przelewu z 4 znaków (np. `K7M2`; alfabet bez mylących znaków 0/O i 1/I, ok. milion kombinacji). Odbiorca musi mieć telefon zarejestrowany do odbioru BLIK na swoim rachunku Alior Banku. Alternatywnie strona wpłaty pokazuje zwykły przelew na ten sam rachunek, z identycznym tytułem i kwotą.

Aplikacja nie inicjuje przelewu i nie ma dostępu do bankowości użytkownika. Nie używa sześciocyfrowych kodów BLIK, PSD2 ani bramki płatniczej.

## Zalecany wariant: osobny Email Worker, bez skrzynki przychodzącej

W produkcji BezReszty powiadomienia odbiera odseparowany Worker `bezreszty-bank-mail` z katalogu `email-worker/`. Aplikacja i SQLite pozostają w jednym kontenerze na Wandzie. Worker nie korzysta z parsera ani endpointu ClassyCash.

- Domena pocztowa: `bezreszty.org.pl`; MX kierują na Cloudflare Email Routing.
- Jedna reguła literalna `wplaty@bezreszty.org.pl` i aktywne subadresowanie obsługują `wplaty+<losowy-alias>@bezreszty.org.pl` każdego organizatora.
- Worker przesyła do `POST /api/bank-mail` surowy RFC822 (do 256 KiB) z HMAC-SHA256 po `timestamp + "\n" + raw`. Nagłówki: `X-Bezreszty-Timestamp` i `X-Bezreszty-Signature`. Okno podpisu: 5 minut.
- Aplikacja weryfikuje HMAC, a następnie niezależnie prawdziwy podpis DKIM banku i całą zgodność rachunku/referencji/kwoty. Samo wysłanie żądania przez Workera nie potwierdza wpłaty.
- Konfiguracja, build, sekret HMAC i reguła Worker są częścią `scripts/deploy-cloudflare.mjs`. Sekret różni się od pozostałych aplikacji.
- Worker nie loguje adresów, treści ani kwot. Błędna odpowiedź backendu powoduje błąd przetwarzania poczty; nie potwierdza doręczenia przed trwałym zapisem zdarzenia.

Nadawca `no-reply@bezreszty.org.pl` jest odrębnym kontem **SMTP** na Outsiderze. Nie potrzebujemy skrzynki bankowych powiadomień, catch-all w IMAP ani dostępu do prywatnej poczty.

## Alternatywny wariant: IMAP

Dla self-hostingu bez Workera można użyć poniższego procesu ze skrzynką IMAP. Wybierz jeden importer, a nie oba równocześnie.

## Dostarczenie e-maila

1. Przygotuj **dedykowaną** domenę/subdomenę np. `powiadomienia.twojadomena.pl` i skrzynkę IMAP. Wszystkie losowe aliasy tej subdomeny mają trafiać do tej skrzynki (catch-all). Nie używaj prywatnej skrzynki operatora.
2. Ustaw `NOTIFICATION_DOMAIN` na tę subdomenę, a `IMAP_HOST`, `IMAP_PORT=993`, `IMAP_USER`, `IMAP_PASSWORD` na skrzynkę. Certyfikat TLS musi być poprawny.
3. W panelu każdy organizator zobaczy oddzielny adres: `<losowy-alias>@powiadomienia.twojadomena.pl`. **Nie zmieniaj nagłówka To ani treści bankowego e-maila.** Routing kopertowy/alias jest dopuszczalny, przepisywanie podpisanych nagłówków i dopiski w treści mogą zepsuć DKIM.
4. Organizator w Alior Online ustawia ten adres dla powiadomień o **uznaniu rachunku** właściwego konta. Przed zmianą ustawień sprawdza dostępne opcje w swoim banku. Nie potrzebujemy jego hasła, cookies, numeru karty ani kodów bankowych.
5. Po zgłoszeniu danych organizator klika „Uruchom test” i wykonuje na swój rachunek testowy przelew z tytułem równym wygenerowanemu czteroznakowemu kodowi z panelu. Odświeżenie strony zachowuje kod; ponowne uruchomienie testu generuje nowy i unieważnia poprzedni. Panel pokazuje odebranie uwierzytelnionego powiadomienia.
6. Operator dodatkowo sprawdza właściciela rachunku i telefon według [VERIFICATION.md](VERIFICATION.md). Dopiero potem akceptuje konto.

Format wiadomości i podpisy zweryfikuj na rzeczywistym bankowym powiadomieniu docelowej skrzynki. Testy repozytorium używają syntetycznych podpisanych e-maili; nie potwierdzają dostarczalności konkretnego dostawcy.

## Co sprawdza importer

- Surowa wiadomość RFC822 do 256 KiB, brak duplikatów istotnych nagłówków.
- Dokładny nadawca `powiadomienia@alior.pl`.
- Poprawny DKIM z domeny z listy `BANK_DKIM_DOMAINS` (domyślnie `alior.pl,aliorbank.pl`); podpisane: From, To i Subject oraz pełne ciało wiadomości; klucz nieoznaczony jako testowy. Czas jest uwierzytelniony przez podpisany Date albo znacznik t= w DKIM. Niepodpisane zewnętrzne nagłówki MIME są ignorowane przy dekodowaniu: dla obsługiwanego multipart granica i nagłówki części pochodzą z podpisanego ciała; inne niepodpisane formaty są odrzucane.
- Data wiadomości nie starsza niż 7 dni i nie więcej niż 5 minut w przyszłości.
- Pojedynczy podpisany adres `To` równy aliasowi znanego organizatora.
- Temat `Uznanie rachunku 46...5420 kwotą 50,00 PLN`, zgodność kwoty w treści i temacie.
- Rachunek z tematu odpowiada zweryfikowanemu rachunkowi organizatora (pełny numer albo pierwsze 2 i ostatnie 4 cyfry maski). Maska sama w sobie nie dowodzi własności — dlatego jest też alias i ręczna weryfikacja.
- Kod wpłaty rozpoznany w tytule: dozwolony dodatkowy tekst, wielkość liter i odstępy w środku kodu (`K 7M2`, `K7 M2`). Kod nie może przylegać do innych liter ani cyfr. Szukamy go tylko wśród oczekujących wpłat tego organizatora (najpierw o tej samej kwocie); gdy pasuje więcej niż jedna, powiadomienie trafia do kwarantanny. Starsze kody `BR-…` nadal działają. Do tego właściciel zbiórki zgodny z aliasem, dokładna kwota w groszach i brak wcześniejszego potwierdzenia.

Weryfikujemy podpis kryptograficznie przez DNS, **nie ufamy tekstowi nagłówka Authentication-Results**. Nie dodawaj domen podpisu bez sprawdzenia rzeczywistego nadawcy i infrastruktury banku. Nie ma przełącznika „pomijaj DKIM”.

## Praca w tle

Proces serwera synchronizuje skrzynkę co 30 sekund. Nie uruchamiaj drugiej repliki ani równoległego synchronizatora na tym samym koncie IMAP. Polecenie diagnostyczne dla zatrzymanej aplikacji:

```sh
npm run mail:sync
```

Importer zapisuje UIDVALIDITY i ostatni UID, przetwarza do 100 wiadomości na przebieg, nie kasuje wiadomości i nie zmienia flag przeczytania. Gdy UIDVALIDITY się zmieni, ponowne przejrzenie skrzynki jest bezpieczne dzięki deduplikacji. Tymczasowy błąd DNS lub połączenia nie przesuwa kursora ponad nieprzetworzoną wiadomość; kolejna próba nastąpi automatycznie.

Dla wariantu IMAP ustaw usuwanie oryginałów u dostawcy zgodnie z polityką instancji (najwyżej 30 dni dla zwykłej diagnostyki). Aplikacja nie usuwa e-maili dostawcy poczty. Wdrożenie bezreszty.org.pl używa Workera, bez skrzynki bankowych powiadomień.

## Kwarantanna

Szczegóły niedopasowanych przelewów są widoczne wyłącznie w `/panel/niedopasowane-wplaty`, po zalogowaniu na konto właściciela rachunku. Zapytanie zawsze używa identyfikatora zalogowanego użytkownika; rola admin nie daje obejścia. Panel `/admin` nie pobiera ani nie wyświetla tej listy. Dopuszczane są tylko przyczyny wskazujące na rozpoznany rachunek (np. `amount_mismatch`, `unknown_or_ambiguous_reference`); rekordy z błędnym rachunkiem, nierozpoznanym odbiorcą lub odrzuconym podpisem nie są ujawniane użytkownikom. Lista nie pokazuje rekordów starszych niż 30 dni.

Zdarzenia te nie zwiększają sum zbiórek. Organizator wyjaśnia je na podstawie własnej historii banku. Nie ma przycisku do zatwierdzania niesprawdzonego e-maila. Pomoc techniczna otrzymuje tylko informacje dobrowolnie przekazane przez organizatora, nie automatyczny dostęp do jego przelewów.

Zapisywane są tylko fingerprint, organizator, kwota, tytuł, maska rachunku, status i referencja wpłaty. Poza opisaną niżej krótkotrwałą kwarantanną treść wiadomości i nazwa bankowego nadawcy nie trafiają do trwałej ewidencji ani logów aplikacji. Metadane niepotwierdzające wpłat są automatycznie usuwane po 30 dniach.

### Krótkotrwała diagnostyka podpisu

Webhook zapisuje wiadomości odrzucone przez DKIM lub niedopasowane do wpłaty w szyfrowanej kwarantannie AES-256-GCM na maksymalnie godzinę (do 20 wiadomości). Klucz wyprowadza HKDF z sekretu webhooka, a fingerprint jest uwierzytelnionymi metadanymi szyfrogramu. W logach pojawiają się wyłącznie status podpisu, domena i brakujące nagłówki, bez treści, adresów odbiorców ani kwot. Serwer usuwa przeterminowane wpisy co 30 sekund; skrypt kopii bazy usuwa kwarantannę z eksportu.

Po poprawieniu i przetestowaniu walidacji administrator infrastruktury może wykonać `docker exec bezreszty-app-1 node scripts/reprocess-bank-mail.js`. Polecenie ponownie sprawdza prawdziwy DKIM i wszystkie warunki dopasowania; nie ma trybu pomijania uwierzytelnienia. Pomyślnie przetworzony oryginał jest usuwany, a zatwierdzone wpłaty są nadal chronione przed powtórzeniem. Rotacja sekretu webhooka uniemożliwia odszyfrowanie wcześniejszej kwarantanny.
