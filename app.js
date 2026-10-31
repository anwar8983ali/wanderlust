if (process.env.NODE_ENV != "production") {
  require("dotenv").config();
}
require("dotenv").config();
const axios = require("axios");
const express = require("express");
const app = express();
const mongoose = require("mongoose");
const path = require("path");
const methodOverride = require("method-override");
const ejsMate = require("ejs-mate");
const ExpressError = require("./utils/ExpressError.js");
const session = require("express-session");
const MongoStore = require("connect-mongo");
const flash = require("connect-flash");
const passport = require("passport");
const LocalStrategy = require("passport-local");
const User = require("./models/user.js");
const bookingRouter = require("./routes/booking.js");
const wishlistRouter = require("./routes/wishlist.js");
const crypto = require("crypto");
const adminRouter = require("./routes/admin.js");

const listingRouter = require("./routes/listing.js");
const reviewRouter = require("./routes/review.js");
const userRouter = require("./routes/user.js");
const searchRoutes = require("./routes/search");
app.use("/search", searchRoutes);

// const MONGO_URL = "mongodb://127.0.0.1:27017/wanderlust";
const dburl = process.env.ATLASDB_URL;

main()
  .then(() => {
    console.log("connected to DB");
  })
  .catch((err) => {
    console.log(err);
  });

async function main() {
  await mongoose.connect(dburl);
}

// app.get("/health", (req, res) => {
//   res.status(200).send("ok");
// });

app.get("/api/autocomplete", async (req, res) => {
  try {
    const query = req.query.q;
    if (!query || query.length < 2) return res.json([]);

    const response = await axios.get(
      "https://api.locationiq.com/v1/autocomplete",
      {
        params: {
          key: process.env.LOCATIONIQ_KEY,
          q: query,
          limit: 5,
          format: "json",
        },
      },
    );

    res.json(response.data);
  } catch (err) {
    console.log("Autocomplete error:", err.message);
    res.json([]);
  }
});

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(methodOverride("_method"));
app.engine("ejs", ejsMate);

app.use(express.static(path.join(__dirname, "/public")));

app.get("/", (req, res) => {
  res.redirect("/listings");
});

const store = MongoStore.create({
  mongoUrl: dburl,
  crypto: {
    secret: process.env.SECRET,
  },
  touchAfter: 24 * 3600,
});

store.on("error", (error) => {
  console.log("error in mongo store", error);
});

const sessionOptions = {
  store,
  secret: process.env.SECRET,
  resave: false,
  saveUninitialized: true,
  cookie: {
    expires: Date.now() + 7 * 24 * 60 * 60 * 1000,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
  },
};

async function sendOTPMail(to, username, otp) {
  await axios.post(
    "https://api.brevo.com/v3/smtp/email",
    {
      sender: { name: "Wanderlust", email: process.env.EMAIL },
      to: [{ email: to }],
      subject: "Wanderlust Password Reset OTP",
      htmlContent: `
        <h2>Password Reset</h2>
        <p>Hello ${username},</p>
        <p>Your OTP is:</p>
        <h1>${otp}</h1>
        <p>This OTP is valid for 5 minutes.</p>
        <p>If you didn't request this, please ignore this email.</p>
      `,
    },
    {
      headers: {
        "api-key": process.env.BREVO_API_KEY,
        "Content-Type": "application/json",
      },
    },
  );
}

app.set("trust proxy", 1);

app.use(session(sessionOptions));
app.use(flash());

app.use(passport.initialize());
app.use(passport.session());
passport.use(new LocalStrategy(User.authenticate()));
passport.serializeUser(User.serializeUser());
passport.deserializeUser(User.deserializeUser());

app.use((req, res, next) => {
  res.locals.success = req.flash("success");
  res.locals.error = req.flash("error");
  res.locals.currUser = req.user;
  next();
});

app.get("/demouser", async (req, res, next) => {
  let fakeUser = new User({
    email: "student@gmail.com",
    username: "delta-student",
  });

  let registeredUser = await User.register(fakeUser, "helloworld");
  res.send(registeredUser);
});

//forget password
app.get("/forgot-password", (req, res) => {
  res.render("user/forgotPassword");
});

app.post("/forgot-password", async (req, res) => {
  const { email } = req.body;

  const user = await User.findOne({ email });

  if (!user) {
    req.flash("error", "Email not registered");
    return res.redirect("/forgot-password");
  }

  const otp = crypto.randomInt(100000, 1000000);

  user.resetOTP = otp.toString();

  user.otpExpiry = Date.now() + 5 * 60 * 1000;

  await user.save();

  try {
    await sendOTPMail(user.email, user.username, otp);
  } catch (e) {
    console.log("Mail error:", e.response ? e.response.data : e.message);
    req.flash("error", "Could not send OTP. Try again.");
    return res.redirect("/forgot-password");
  }

  res.redirect("/verify-otp");
});

app.get("/verify-otp",(req,res)=>{
    res.render("user/verifyOTP");
});


app.post("/verify-otp", async (req, res) => {
  try {
    const { email, otp } = req.body;

    console.log("Verify OTP route called");

    if (!email || !otp) {
      req.flash("error", "Email and OTP are required");
      return res.redirect("/verify-otp");
    }

    const user = await User.findOne({ email });

    if (!user) {
      req.flash("error", "User not found");
      return res.redirect("/verify-otp");
    }

    if (String(user.resetOTP) !== String(otp).trim()) {
      req.flash("error", "Invalid OTP");
      return res.redirect("/verify-otp");
    }

    if (!user.otpExpiry || user.otpExpiry.getTime() < Date.now()) {
      req.flash("error", "OTP expired");
      return res.redirect("/forgot-password");
    }

    return res.redirect(
      `/reset-password?email=${encodeURIComponent(email)}`
    );
  } catch (err) {
    console.error("OTP verification error:", err);
    req.flash("error", "Something went wrong");
    return res.redirect("/verify-otp");
  }
});


app.get("/reset-password",(req,res)=>{

    const {email}=req.query;

    res.render("user/resetPassword",{email});

});

app.post("/reset-password",async(req,res)=>{

    const {email,password}=req.body;

    const user=await User.findOne({email});

    if(!user){
        req.flash("error","User not found");
        return res.redirect("/forgot-password");
    }

    await user.setPassword(password);

    user.resetOTP=undefined;
    user.otpExpiry=undefined;

    await user.save();

    req.flash("success","Password changed successfully.");

    res.redirect("/login");

});

app.use("/listings", listingRouter);
app.use("/", wishlistRouter);
app.use("/", bookingRouter);
app.use("/", adminRouter);
app.use("/listings/:id/reviews", reviewRouter);
app.use("/", userRouter);
const Listing = require("./models/listing"); // your MongoDB model

//search

app.get("/search", async (req, res) => {
  const query = req.query.q?.trim(); // trim extra spaces

  // If query is empty or only spaces → no results
  if (!query) {
    return res.render("search/searchResults", { listings: [], query });
  }

  // Search by title OR location (case-insensitive)
  const listings = await Listing.find({
    $or: [
      { title: { $regex: query, $options: "i" } },
      { location: { $regex: query, $options: "i" } },
      { country: { $regex: query, $options: "i" } },
    ],
  });

  // Render only matching listings
  res.render("search/searchResults", { listings, query });
});

const { GoogleGenerativeAI } = require("@google/generative-ai");

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

app.post("/chatbot", async (req, res) => {
  try {
    const userMessage = req.body.message;

    // Use fast Gemini model
    const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

    const result = await model.generateContent(userMessage);
    const reply = result.response.text();

    res.json({ reply });
  } catch (err) {
    console.error("Gemini error:", err);
    res.json({ reply: "⚠️ Gemini is taking too long or failed." });
  }
});

// 404 Route - Fixed version
app.all("*", (req, res, next) => {
  next(new ExpressError(404, "Page not found"));
});

// Error handler
app.use((err, req, res, next) => {
  let { status = 500, message = "Something went wrong" } = err;
  res.status(status).render("error.ejs", { err });
});

app.listen(process.env.PORT || 8080, () => {
  console.log("server is listening");
});
