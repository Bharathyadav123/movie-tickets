const express = require('express');
const path = require('path');
const mysql = require('mysql2');
const QRCode = require("qrcode");

const app = express();

// DB connection
const db = mysql.createConnection({
  host: 'localhost',
  user: 'root',
  password: '@Bharath123',
  database: 'movie_booking'
});

db.connect(err => {
  if (err) {
    console.error('DB connection error:', err);
    process.exit(1);
  }
  console.log('MySQL connected');
});

// View engine & static
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));

// Body parsing (so req.body works)
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

/* --------------------------
   HOME: list movies
-------------------------- */
app.get('/', (req, res) => {
  db.query('SELECT * FROM movies', (err, movies) => {
    if (err) return res.status(500).send('DB error');
    res.render('index', { movies });
  });
});

/* --------------------------
   MOVIE DETAILS + SHOWS
-------------------------- */
app.get('/movie/:id', (req, res) => {
  const movieId = req.params.id;
  const selectedDate = req.query.date || null; // YYYY-MM-DD

  const movieQuery = 'SELECT * FROM movies WHERE id = ?';

  const datesQuery = `
    SELECT DISTINCT DATE_FORMAT(show_time, '%Y-%m-%d') AS show_date
    FROM shows
    WHERE movie_id = ?
      AND show_time >= CURDATE()
    ORDER BY show_date
    LIMIT 7
  `;

  const showsQuery = `
    SELECT s.id, s.show_time, s.total_seats,
           COALESCE(SUM(CASE WHEN ss.is_booked = 1 THEN 1 ELSE 0 END), 0) AS booked_seats
    FROM shows s
    LEFT JOIN show_seats ss ON s.id = ss.show_id
    WHERE s.movie_id = ?
      ${selectedDate ? "AND DATE(s.show_time) = ?" : ""}
    GROUP BY s.id
    ORDER BY s.show_time
  `;

  db.query(movieQuery, [movieId], (err, movieRows) => {
    if (err || movieRows.length === 0) return res.status(404).send('Movie not found');

    db.query(datesQuery, [movieId], (err2, dateRows) => {
      if (err2) return res.status(500).send('DB error');

      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const dates = dateRows.map(r => {
        const iso = r.show_date;
        const d = new Date(iso + "T00:00:00");
        const diffDays = Math.round((d - today) / (24 * 60 * 60 * 1000));

        return {
          iso,
          hasShows: true,
          label: diffDays === 0 ? "TODAY" : diffDays === 1 ? "TOM" : d.toLocaleDateString('en-IN', { weekday: 'short' }).toUpperCase(),
          day: String(d.getDate()).padStart(2, '0'),
          mon: d.toLocaleDateString('en-IN', { month: 'short' }).toUpperCase()
        };
      });

      const params = selectedDate ? [movieId, selectedDate] : [movieId];

      db.query(showsQuery, params, (err3, shows) => {
        if (err3) return res.status(500).send('DB error');

        shows = shows.map(s => ({
          ...s,
          available_seats: s.total_seats - s.booked_seats
        }));

        res.render('movie', {
          movie: movieRows[0],
          shows,
          dates,
          selectedDate
        });
      });
    });
  });
});

/* --------------------------
   BOOK PAGE (seat selection)
-------------------------- */
app.get('/book/:showId', (req, res) => {
  const showId = req.params.showId;

  const showQuery = `
    SELECT s.id AS show_id, s.show_time, s.total_seats,
           m.title, m.price
    FROM shows s
    JOIN movies m ON m.id = s.movie_id
    WHERE s.id = ?`;

  const seatsQuery = `
    SELECT seat_label, is_booked
    FROM show_seats
    WHERE show_id = ?
    ORDER BY seat_label;
  `;

  db.query(showQuery, [showId], (err, sRows) => {
    if (err || sRows.length === 0) return res.status(404).send('Show not found');
    const show = sRows[0];

    db.query(seatsQuery, [showId], (err2, seats) => {
      if (err2) return res.status(500).send('DB error');

      const available = seats.filter(seat => seat.is_booked === 0).length;
      res.render('book', { show, seats, available });
    });
  });
});

/* --------------------------
   BOOK POST: validate seats
   then go to PAYMENT page
-------------------------- */
app.post('/book/:showId', (req, res) => {
  const showId = req.params.showId;
  const name = req.body.name;

  const selectedSeats = Array.isArray(req.body.seats)
    ? req.body.seats
    : (req.body.seats ? [req.body.seats] : []);

  const seatsCount = selectedSeats.length;

  if (!name || seatsCount === 0) {
    return res.status(400).send('Please select seats and name.');
  }

  // get price from movie (your schema uses movies.price)
  const priceQuery = `
    SELECT m.price
    FROM shows s
    JOIN movies m ON m.id = s.movie_id
    WHERE s.id = ?
  `;

  db.query(priceQuery, [showId], (err0, priceRows) => {
    if (err0 || priceRows.length === 0) return res.status(500).send("Price error");
    const price = Number(priceRows[0].price || 0);
    const amount = price * seatsCount;

    // Check seats are free
    const checkQuery = `
      SELECT seat_label
      FROM show_seats
      WHERE show_id = ?
        AND seat_label IN (?)
        AND is_booked = 0
    `;

    db.query(checkQuery, [showId, selectedSeats], (err, rows) => {
      if (err || rows.length !== seatsCount) {
        return res.status(400).send('Some seats are unavailable.');
      }

      // Redirect to payment page (do not book yet)
      const seatsParam = encodeURIComponent(selectedSeats.join(','));
      res.redirect(`/payment/${showId}?name=${encodeURIComponent(name)}&seats=${seatsParam}&amount=${amount}`);
    });
  });
});

/* --------------------------
   PAYMENT PAGE (QR + UTR)
-------------------------- */
app.get("/payment/:showId", async (req, res) => {
  const showId = req.params.showId;
  const name = req.query.name || "";
  const seats = req.query.seats || "";     // A1,A2
  const amount = req.query.amount || "0";

  // Set your real UPI ID here
  const upiId = "yourname@oksbi";
  const payeeName = "My Movie Tickets";
  const note = `Show ${showId} Seats ${seats}`;

  const upiUrl =
    `upi://pay?pa=${encodeURIComponent(upiId)}` +
    `&pn=${encodeURIComponent(payeeName)}` +
    `&am=${encodeURIComponent(amount)}` +
    `&cu=INR` +
    `&tn=${encodeURIComponent(note)}`;

  const qrDataUrl = await QRCode.toDataURL(upiUrl);

  res.render("payment", { showId, name, seats, amount, upiId, upiUrl, qrDataUrl });
});

/* --------------------------
   CONFIRM PAYMENT (POST)
   -> create booking + update seats
-------------------------- */
app.post("/confirm-payment", (req, res) => {
  const { showId, name, seats, amount, utr } = req.body;

  if (!showId || !name || !seats || !utr) {
    return res.status(400).send("Missing data. Please fill all fields.");
  }

  const selectedSeats = seats.split(",").map(s => s.trim()).filter(Boolean);
  const seatsCount = selectedSeats.length;

  if (seatsCount === 0) return res.status(400).send("No seats selected.");

  // Re-check seats before booking (very important)
  const checkQuery = `
    SELECT seat_label
    FROM show_seats
    WHERE show_id = ?
      AND seat_label IN (?)
      AND is_booked = 0
  `;

  db.query(checkQuery, [showId, selectedSeats], (err, rows) => {
    if (err || rows.length !== seatsCount) {
      return res.status(400).send("Some seats got booked by someone else. Please try again.");
    }

    // Insert booking (add utr + status columns if you have them; else ignore)
    // If your bookings table doesn't have utr/status columns, first add them.
    const insertQuery = `
      INSERT INTO bookings (show_id, customer_name, seats, seat_labels, utr, payment_status)
      VALUES (?,?,?,?,?,?)
    `;

    db.query(insertQuery, [showId, name, seatsCount, selectedSeats.join(','), utr, "CONFIRMED"], (err2, result) => {
      if (err2) {
        // If your table doesn't have utr/payment_status columns, this will fail.
        // Then use the fallback query below (see note after code).
        return res.status(500).send("Booking insert error: " + err2.message);
      }

      const updateQuery = `
        UPDATE show_seats
        SET is_booked = 1, booked_by_booking_id = ?
        WHERE show_id = ? AND seat_label IN (?)
      `;

      db.query(updateQuery, [result.insertId, showId, selectedSeats], (err3) => {
        if (err3) return res.status(500).send("Seat update error");

        res.redirect('/success/' + result.insertId);
      });
    });
  });
});

/* --------------------------
   BOOKING SUCCESS PAGE
-------------------------- */
app.get('/success/:bookingId', (req, res) => {
  const id = req.params.bookingId;
  const query = `
    SELECT b.id, b.customer_name, b.seats, b.booked_at,
           b.utr, b.payment_status,
           s.show_time, m.title, m.price
    FROM bookings b
    JOIN shows s ON b.show_id = s.id
    JOIN movies m ON s.movie_id = m.id
    WHERE b.id = ?`;

  db.query(query, [id], (err, rows) => {
    if (err || rows.length === 0) return res.status(404).send('Booking not found');
    res.render('success', { booking: rows[0] });
  });
});

const PORT = 3000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
