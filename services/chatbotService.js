const mongoose = require("mongoose");
const { GoogleGenerativeAI, SchemaType } = require("@google/generative-ai");
const Listing = require("../models/listing");
const Booking = require("../models/booking");
const User = require("../models/user");

const CATEGORIES = [
  "Trending",
  "Rooms",
  "Iconic cities",
  "Mountains",
  "Castles",
  "Amazing pools",
  "Farms",
  "Camping",
  "Arctic",
  "Domes",
  "Boats",
];

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const MAX_TOOL_ROUNDS = 5;
const MAX_HISTORY_MESSAGES = 12;

const TOOL_STATUS_LABELS = {
  search_listings: "Searching Wanderlust listings...",
  get_listing_details: "Reading listing details & guest reviews...",
  check_listing_availability: "Checking live availability & pricing...",
  get_platform_stats: "Fetching Wanderlust catalog highlights...",
  get_my_trips_and_wishlist: "Checking your trips & saved wishlist...",
};

const TOOL_DECLARATIONS = [
  {
    name: "search_listings",
    description:
      "Search, filter, and sort Wanderlust vacation rental listings in MongoDB. Use this for finding stays by destination, keywords, category, price range, minimum spots, minimum rating, or ranking by trending/price/rating.",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        query: {
          type: SchemaType.STRING,
          description:
            "Keyword to match against title, description, location, or country (e.g., 'Manali', 'villa', 'backwaters').",
        },
        category: {
          type: SchemaType.STRING,
          format: "enum",
          enum: CATEGORIES,
          description: "Exact Wanderlust listing category.",
        },
        location: {
          type: SchemaType.STRING,
          description: "City, state, or country name filter.",
        },
        minPrice: {
          type: SchemaType.NUMBER,
          description: "Minimum nightly price in INR (₹).",
        },
        maxPrice: {
          type: SchemaType.NUMBER,
          description: "Maximum nightly price in INR (₹).",
        },
        minSpots: {
          type: SchemaType.INTEGER,
          description: "Minimum totalSpots required.",
        },
        minRating: {
          type: SchemaType.NUMBER,
          description: "Minimum average guest rating from 1 to 5.",
        },
        sortBy: {
          type: SchemaType.STRING,
          format: "enum",
          enum: ["trending", "price_asc", "price_desc", "rating_desc", "newest"],
          description: "How to order matching listings.",
        },
        limit: {
          type: SchemaType.INTEGER,
          description: "Maximum number of results to return (default 8, max 15).",
        },
      },
    },
  },
  {
    name: "get_listing_details",
    description:
      "Fetch full details for a single Wanderlust listing including description, host username, spots, AI review summary, star rating breakdown, and recent guest reviews.",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        listingId: {
          type: SchemaType.STRING,
          description: "24-character MongoDB ObjectId of the listing.",
        },
        titleQuery: {
          type: SchemaType.STRING,
          description: "Listing title or partial title if listingId is not known.",
        },
      },
    },
  },
  {
    name: "check_listing_availability",
    description:
      "Check live booking availability and calculate exact total price (nights × price × spots) for a Wanderlust listing, optionally for specific check-in/check-out dates and number of spots.",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        listingId: {
          type: SchemaType.STRING,
          description: "24-character MongoDB ObjectId of the listing.",
        },
        titleQuery: {
          type: SchemaType.STRING,
          description: "Listing title or partial title if listingId is not known.",
        },
        checkIn: {
          type: SchemaType.STRING,
          description: "Check-in date in YYYY-MM-DD format.",
        },
        checkOut: {
          type: SchemaType.STRING,
          description: "Check-out date in YYYY-MM-DD format.",
        },
        spotsRequested: {
          type: SchemaType.INTEGER,
          description: "Number of spots/rooms requested (defaults to 1).",
        },
      },
    },
  },
  {
    name: "get_platform_stats",
    description:
      "Get an overview of all Wanderlust listings: total count, counts and price ranges per category, top trending stays, and highest-rated stays.",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        includeTopListings: {
          type: SchemaType.BOOLEAN,
          description: "Whether to include top trending and top-rated listings.",
        },
      },
    },
  },
  {
    name: "get_my_trips_and_wishlist",
    description:
      "Fetch the currently logged-in user's Wanderlust bookings (My Trips) and saved favorite listings (Wishlist).",
    parameters: {
      type: SchemaType.OBJECT,
      properties: {},
    },
  },
];

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatINR(amount) {
  if (typeof amount !== "number" || Number.isNaN(amount)) return "N/A";
  return `₹${amount.toLocaleString("en-IN")}`;
}

function getCoverImage(doc) {
  if (doc?.image?.url) return doc.image.url;
  if (Array.isArray(doc?.images) && doc.images.length > 0 && doc.images[0]?.url) {
    return doc.images[0].url;
  }
  return "";
}

function serializeListingCard(doc) {
  const id = String(doc._id);
  return {
    id,
    title: doc.title,
    url: `/listings/${id}`,
    location: doc.location || "",
    country: doc.country || "",
    category: doc.category || "Trending",
    price: doc.price ?? null,
    priceFormatted: formatINR(doc.price),
    totalSpots: doc.totalSpots || 1,
    avgRating: doc.avgRating != null ? Number(doc.avgRating) : null,
    reviewCount: doc.reviewCount ?? (Array.isArray(doc.reviews) ? doc.reviews.length : 0),
    bookingCount: doc.bookingCount ?? 0,
    favoriteCount: doc.favoriteCount ?? 0,
    imageUrl: getCoverImage(doc),
    reviewSummary: doc.reviewSummary || "",
    description: doc.description || "",
  };
}

function buildListingStatsPipeline(matchStage = {}) {
  const stages = [];
  if (Object.keys(matchStage).length > 0) {
    stages.push({ $match: matchStage });
  }
  stages.push(
    {
      $lookup: {
        from: "bookings",
        localField: "_id",
        foreignField: "listing",
        as: "bookingData",
      },
    },
    {
      $lookup: {
        from: "users",
        localField: "_id",
        foreignField: "favorites",
        as: "favoritedBy",
      },
    },
    {
      $lookup: {
        from: "reviews",
        localField: "reviews",
        foreignField: "_id",
        as: "reviewData",
      },
    },
    {
      $addFields: {
        bookingCount: { $size: "$bookingData" },
        reviewCount: { $size: { $ifNull: ["$reviews", []] } },
        favoriteCount: { $size: "$favoritedBy" },
        avgRating: {
          $cond: [
            { $gt: [{ $size: "$reviewData" }, 0] },
            { $round: [{ $avg: "$reviewData.rating" }, 1] },
            null,
          ],
        },
      },
    },
    {
      $addFields: {
        trendingScore: {
          $add: [
            { $multiply: ["$bookingCount", 3] },
            { $multiply: ["$reviewCount", 2] },
            "$favoriteCount",
          ],
        },
      },
    },
    {
      $project: {
        bookingData: 0,
        favoritedBy: 0,
        reviewData: 0,
      },
    }
  );
  return stages;
}

async function resolveListingDoc({ listingId, titleQuery }) {
  if (listingId && mongoose.Types.ObjectId.isValid(listingId)) {
    const byId = await Listing.findById(listingId)
      .populate({ path: "reviews", populate: { path: "auther", select: "username" } })
      .populate("owner", "username");
    if (byId) return byId;
  }

  if (titleQuery && typeof titleQuery === "string") {
    const safe = escapeRegex(titleQuery.trim());
    const regex = new RegExp(safe, "i");
    const byTitle = await Listing.findOne({
      $or: [{ title: regex }, { location: regex }],
    })
      .populate({ path: "reviews", populate: { path: "auther", select: "username" } })
      .populate("owner", "username");
    if (byTitle) return byTitle;
  }

  return null;
}

async function toolSearchListings(args = {}) {
  const andConditions = [];

  if (args.query && String(args.query).trim()) {
    const safe = escapeRegex(String(args.query).trim());
    const regex = new RegExp(safe, "i");
    andConditions.push({
      $or: [
        { title: regex },
        { description: regex },
        { location: regex },
        { country: regex },
        { category: regex },
      ],
    });
  }

  if (args.location && String(args.location).trim()) {
    const safeLoc = escapeRegex(String(args.location).trim());
    const locRegex = new RegExp(safeLoc, "i");
    andConditions.push({
      $or: [{ location: locRegex }, { country: locRegex }, { title: locRegex }],
    });
  }

  if (args.category && CATEGORIES.includes(args.category) && args.category !== "Trending") {
    andConditions.push({ category: args.category });
  }

  const priceFilter = {};
  if (typeof args.minPrice === "number" && !Number.isNaN(args.minPrice)) {
    priceFilter.$gte = args.minPrice;
  }
  if (typeof args.maxPrice === "number" && !Number.isNaN(args.maxPrice)) {
    priceFilter.$lte = args.maxPrice;
  }
  if (Object.keys(priceFilter).length > 0) {
    andConditions.push({ price: priceFilter });
  }

  if (typeof args.minSpots === "number" && args.minSpots > 0) {
    andConditions.push({ totalSpots: { $gte: Math.floor(args.minSpots) } });
  }

  const matchStage =
    andConditions.length === 1
      ? andConditions[0]
      : andConditions.length > 1
        ? { $and: andConditions }
        : {};

  const pipeline = buildListingStatsPipeline(matchStage);

  if (typeof args.minRating === "number" && !Number.isNaN(args.minRating)) {
    pipeline.push({ $match: { avgRating: { $gte: args.minRating } } });
  }

  const sortMap = {
    price_asc: { price: 1, _id: -1 },
    price_desc: { price: -1, _id: -1 },
    rating_desc: { avgRating: -1, reviewCount: -1, _id: -1 },
    newest: { _id: -1 },
    trending: { trendingScore: -1, _id: -1 },
  };
  const sortStage = sortMap[args.sortBy] || sortMap.trending;
  const limit = Math.min(Math.max(Number(args.limit) || 8, 1), 15);

  pipeline.push({ $sort: sortStage }, { $limit: limit });

  const docs = await Listing.aggregate(pipeline);
  const listings = docs.map((doc) => ({
    ...serializeListingCard(doc),
    shortDescription: doc.description ? doc.description.slice(0, 220) : "",
  }));

  return {
    count: listings.length,
    listings,
  };
}

async function toolGetListingDetails(args = {}) {
  const listing = await resolveListingDoc(args);
  if (!listing) {
    return { found: false, message: "No matching listing was found." };
  }

  const reviews = listing.reviews || [];
  const totalReviews = reviews.length;
  const avgRating =
    totalReviews > 0
      ? Number(
          (reviews.reduce((sum, r) => sum + Number(r.rating || 0), 0) / totalReviews).toFixed(1)
        )
      : null;

  const ratingCounts = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  reviews.forEach((r) => {
    const star = Number(r.rating);
    if (ratingCounts[star] !== undefined) ratingCounts[star] += 1;
  });

  const now = new Date();
  const activeBookings = await Booking.find({
    listing: listing._id,
    status: "confirmed",
    checkOut: { $gt: now },
  }).select("checkIn checkOut spotsBooked");

  const card = serializeListingCard({
    ...listing.toObject(),
    avgRating,
    reviewCount: totalReviews,
    bookingCount: activeBookings.length,
  });

  return {
    found: true,
    listing: {
      ...card,
      description: listing.description || "",
      ownerUsername: listing.owner?.username || "Wanderlust Host",
      photoCount: (listing.image?.url ? 1 : 0) + (listing.images?.length || 0),
      ratingBreakdown: ratingCounts,
      upcomingConfirmedBookingsCount: activeBookings.length,
      recentReviews: reviews
        .slice(-10)
        .reverse()
        .map((r) => ({
          rating: r.rating,
          comment: r.comment,
          author: r.auther?.username || "Guest",
          createdAt: r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 10) : null,
        })),
    },
  };
}

async function toolCheckListingAvailability(args = {}) {
  const listing = await resolveListingDoc(args);
  if (!listing) {
    return { found: false, message: "No matching listing was found." };
  }

  const totalSpots = listing.totalSpots || 1;
  const spotsRequested = Math.max(parseInt(args.spotsRequested, 10) || 1, 1);
  const now = new Date();

  const futureBookings = await Booking.find({
    listing: listing._id,
    status: "confirmed",
    checkOut: { $gt: now },
  })
    .sort({ checkIn: 1 })
    .select("checkIn checkOut spotsBooked");

  const card = serializeListingCard({
    ...listing.toObject(),
    bookingCount: futureBookings.length,
  });

  if (args.checkIn && args.checkOut) {
    const checkInDate = new Date(args.checkIn);
    const checkOutDate = new Date(args.checkOut);

    if (Number.isNaN(checkInDate.getTime()) || Number.isNaN(checkOutDate.getTime())) {
      return {
        found: true,
        listing: card,
        error: "Invalid check-in or check-out date format. Use YYYY-MM-DD.",
      };
    }

    if (checkInDate >= checkOutDate) {
      return {
        found: true,
        listing: card,
        error: "Check-out date must be after check-in date.",
      };
    }

    const overlapping = futureBookings.filter(
      (b) => b.checkIn < checkOutDate && b.checkOut > checkInDate
    );
    const spotsAlreadyBooked = overlapping.reduce(
      (sum, b) => sum + (b.spotsBooked || 1),
      0
    );
    const spotsRemaining = Math.max(totalSpots - spotsAlreadyBooked, 0);
    const totalNights = Math.ceil((checkOutDate - checkInDate) / (1000 * 60 * 60 * 24));
    const estimatedTotalPrice = totalNights * (listing.price || 0) * spotsRequested;

    return {
      found: true,
      listing: card,
      checkIn: checkInDate.toISOString().slice(0, 10),
      checkOut: checkOutDate.toISOString().slice(0, 10),
      totalNights,
      spotsRequested,
      totalSpots,
      spotsAlreadyBooked,
      spotsRemaining,
      available: spotsRequested <= spotsRemaining,
      pricePerNight: listing.price,
      pricePerNightFormatted: formatINR(listing.price),
      estimatedTotalPrice,
      estimatedTotalPriceFormatted: formatINR(estimatedTotalPrice),
    };
  }

  return {
    found: true,
    listing: card,
    totalSpots,
    pricePerNight: listing.price,
    pricePerNightFormatted: formatINR(listing.price),
    upcomingBookedRanges: futureBookings.slice(0, 10).map((b) => ({
      checkIn: b.checkIn.toISOString().slice(0, 10),
      checkOut: b.checkOut.toISOString().slice(0, 10),
      spotsBooked: b.spotsBooked || 1,
    })),
  };
}

async function toolGetPlatformStats() {
  const [totalListings, categoryStats, priceAgg, topTrendingDocs, topRatedDocs] =
    await Promise.all([
      Listing.countDocuments(),
      Listing.aggregate([
        {
          $group: {
            _id: "$category",
            count: { $sum: 1 },
            minPrice: { $min: "$price" },
            maxPrice: { $max: "$price" },
            avgPrice: { $avg: "$price" },
          },
        },
        { $sort: { count: -1 } },
      ]),
      Listing.aggregate([
        {
          $group: {
            _id: null,
            minPrice: { $min: "$price" },
            maxPrice: { $max: "$price" },
            avgPrice: { $avg: "$price" },
          },
        },
      ]),
      Listing.aggregate([...buildListingStatsPipeline(), { $sort: { trendingScore: -1, _id: -1 } }, { $limit: 5 }]),
      Listing.aggregate([
        ...buildListingStatsPipeline(),
        { $match: { reviewCount: { $gt: 0 } } },
        { $sort: { avgRating: -1, reviewCount: -1 } },
        { $limit: 5 },
      ]),
    ]);

  return {
    totalListings,
    availableCategories: CATEGORIES,
    priceOverview: priceAgg[0]
      ? {
          minPrice: priceAgg[0].minPrice,
          maxPrice: priceAgg[0].maxPrice,
          avgPrice: Math.round(priceAgg[0].avgPrice),
        }
      : null,
    categories: categoryStats.map((c) => ({
      category: c._id || "Uncategorized",
      count: c.count,
      minPrice: c.minPrice,
      maxPrice: c.maxPrice,
      avgPrice: Math.round(c.avgPrice || 0),
    })),
    topTrending: topTrendingDocs.map(serializeListingCard),
    topRated: topRatedDocs.map(serializeListingCard),
  };
}

async function toolGetMyTripsAndWishlist(user) {
  if (!user?._id) {
    return {
      authenticated: false,
      message: "User is not logged in. Ask them to sign in at /login to view My Trips and Wishlist.",
    };
  }

  const now = new Date();
  const [bookings, userDoc] = await Promise.all([
    Booking.find({ user: user._id }).populate("listing").sort({ checkIn: 1 }),
    User.findById(user._id).populate("favorites"),
  ]);

  const trips = bookings.map((b) => {
    let displayStatus = b.status;
    if (b.status === "confirmed" && b.checkOut < now) {
      displayStatus = "completed";
    }
    return {
      bookingId: String(b._id),
      status: displayStatus,
      checkIn: b.checkIn.toISOString().slice(0, 10),
      checkOut: b.checkOut.toISOString().slice(0, 10),
      totalNights: b.totalNights,
      spotsBooked: b.spotsBooked || 1,
      totalPriceFormatted: formatINR(b.totalPrice),
      listing: b.listing ? serializeListingCard(b.listing) : null,
    };
  });

  const wishlist = (userDoc?.favorites || []).map(serializeListingCard);

  return {
    authenticated: true,
    username: user.username,
    tripsCount: trips.length,
    wishlistCount: wishlist.length,
    trips,
    wishlist,
  };
}

async function executeToolCall(name, args, user) {
  switch (name) {
    case "search_listings":
      return toolSearchListings(args);
    case "get_listing_details":
      return toolGetListingDetails(args);
    case "check_listing_availability":
      return toolCheckListingAvailability(args);
    case "get_platform_stats":
      return toolGetPlatformStats(args);
    case "get_my_trips_and_wishlist":
      return toolGetMyTripsAndWishlist(user);
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

function collectCardsFromToolResult(name, result, cardMap) {
  if (!result || typeof result !== "object") return;

  const pushListing = (item) => {
    if (!item?.id) return;
    if (!cardMap.has(item.id)) {
      cardMap.set(item.id, item);
    }
  };

  if (Array.isArray(result.listings)) {
    result.listings.forEach(pushListing);
  }
  if (result.listing) {
    pushListing(result.listing);
  }
  if (name === "get_platform_stats") {
    (result.topTrending || []).forEach(pushListing);
    (result.topRated || []).forEach(pushListing);
  }
  if (name === "get_my_trips_and_wishlist") {
    (result.wishlist || []).forEach(pushListing);
    (result.trips || []).forEach((t) => t.listing && pushListing(t.listing));
  }
}

function sanitizeHistory(rawHistory) {
  if (!Array.isArray(rawHistory) || rawHistory.length === 0) return [];

  const cleaned = [];
  for (const item of rawHistory) {
    if (!item || (item.role !== "user" && item.role !== "model")) continue;
    const rawText =
      typeof item.text === "string"
        ? item.text
        : Array.isArray(item.parts) && typeof item.parts[0]?.text === "string"
          ? item.parts[0].text
          : "";
    const text = rawText.trim().slice(0, 4000);
    if (!text) continue;

    if (cleaned.length === 0 && item.role !== "user") continue;
    if (cleaned.length > 0 && cleaned[cleaned.length - 1].role === item.role) {
      cleaned[cleaned.length - 1] = { role: item.role, parts: [{ text }] };
      continue;
    }
    cleaned.push({ role: item.role, parts: [{ text }] });
  }

  while (cleaned.length > 0 && cleaned[cleaned.length - 1].role !== "model") {
    cleaned.pop();
  }

  return cleaned.slice(-MAX_HISTORY_MESSAGES);
}

async function resolvePageContext(pageContext = {}) {
  const info = {
    pathname: typeof pageContext.pathname === "string" ? pageContext.pathname : "/",
    activeCategory: typeof pageContext.activeCategory === "string" ? pageContext.activeCategory : null,
    currentListing: null,
  };

  if (pageContext.currentListingId && mongoose.Types.ObjectId.isValid(pageContext.currentListingId)) {
    const doc = await Listing.findById(pageContext.currentListingId).select(
      "title location country category price totalSpots"
    );
    if (doc) {
      info.currentListing = {
        id: String(doc._id),
        title: doc.title,
        location: doc.location,
        country: doc.country,
        category: doc.category,
        price: doc.price,
        totalSpots: doc.totalSpots || 1,
      };
    }
  }

  return info;
}

function buildSystemInstruction({ user, resolvedContext }) {
  const today = new Date().toISOString().slice(0, 10);
  const lines = [
    "You are Wanderlust Assistant, a thoughtful, articulate travel & stay concierge for the Wanderlust vacation-rental platform.",
    `Today's date is ${today}. All prices on Wanderlust are in Indian Rupees (₹, INR).`,
    "",
    "GROUNDING & ACCURACY RULES:",
    "- Whenever the user asks about listings, destinations, prices, categories, ratings, reviews, availability, host names, or platform totals, ALWAYS call the provided database tools first instead of guessing.",
    "- NEVER invent listing titles, IDs, prices, ratings, reviews, or availability dates. Only cite facts returned by tools.",
    "- When referencing any Wanderlust listing in prose or tables, include a clickable markdown link using its exact URL: [Listing Title](/listings/<id>).",
    "- If no listings match the user's constraints, clearly say so and suggest relaxing price/location/category filters or show top available alternatives.",
    "",
    "RESPONSE STYLE (Claude-style clarity & structure):",
    "- Be calm, concise, direct, and helpful — avoid robotic filler or hype.",
    "- Lead with a crisp 1-2 sentence direct answer.",
    "- Organize multi-item details cleanly using Markdown headings (`###`), bullet lists with **bold labels**, and **Markdown tables** whenever comparing 2+ listings or showing price/date breakdowns.",
    "- Include exact math when calculating stay totals (e.g., `3 nights × ₹4,500 × 2 spots = **₹27,000**`).",
    "- Keep responses scannable inside a chat panel: highlight the best 3-6 options rather than dumping walls of unformatted text.",
    "",
    "PLATFORM FEATURES YOU CAN EXPLAIN ACCURATELY:",
    "- Listings have categories (Trending, Rooms, Iconic cities, Mountains, Castles, Amazing pools, Farms, Camping, Arctic, Domes, Boats), multi-spot availability (`totalSpots`), Leaflet maps, guest star ratings & AI review summaries.",
    "- Guests can save listings to `/wishlist`, book date ranges & multiple spots on `/listings/:id` (past bookings automatically release dates), manage trips at `/bookings/my-trips`, or search nearby stays via Near Me.",
  ];

  if (user?.username) {
    lines.push(`- Current user is logged in as "${user.username}" (can check My Trips and Wishlist via get_my_trips_and_wishlist).`);
  } else {
    lines.push("- Current user is browsing as a guest (not logged in; direct them to /login for booking, wishlist, or My Trips).");
  }

  if (resolvedContext.currentListing) {
    const l = resolvedContext.currentListing;
    lines.push(
      `- CURRENTLY VIEWED LISTING: The user is on the page for "${l.title}" (ID: ${l.id}, ${l.location}, ${l.country}, Category: ${l.category}, ${formatINR(l.price)}/night, ${l.totalSpots} spot(s)). If they say "this listing", "this place", "this stay", "here", or "it", inspect listingId "${l.id}" with get_listing_details or check_listing_availability.`
    );
  } else if (resolvedContext.activeCategory) {
    lines.push(`- CURRENTLY VIEWED FILTER: The user is browsing the "${resolvedContext.activeCategory}" category.`);
  }

  return lines.join("\n");
}

function buildSuggestedPrompts({ resolvedContext, returnedListings, user }) {
  if (resolvedContext.currentListing) {
    const title = resolvedContext.currentListing.title;
    return [
      `Summarize guest reviews for ${title}`,
      `Calculate price for 3 nights & 2 spots here`,
      `Check upcoming booked dates for this stay`,
      `Find similar stays near ${resolvedContext.currentListing.location}`,
    ];
  }

  if (returnedListings.length >= 2) {
    const first = returnedListings[0];
    const second = returnedListings[1];
    return [
      `Compare ${first.title} vs ${second.title}`,
      `What do guest reviews say about ${first.title}?`,
      `Check availability & 3-night cost for ${first.title}`,
      user ? "Show my booked trips & wishlist" : "Show top-rated stays under ₹6,000",
    ];
  }

  if (returnedListings.length === 1) {
    const only = returnedListings[0];
    return [
      `Show full reviews for ${only.title}`,
      `Calculate 4 nights for 1 spot at ${only.title}`,
      `Find other stays in ${only.location || only.category}`,
      "Show top trending listings",
    ];
  }

  return [
    "Show top trending stays right now",
    "Find stays under ₹5,000 per night",
    "Compare Mountains vs Amazing pools listings",
    user ? "Summarize my trips and wishlist" : "Which listings have the highest ratings?",
  ];
}

function selectRelevantCards(replyText, cardMap) {
  const all = Array.from(cardMap.values());
  if (all.length === 0) return [];

  const mentioned = all.filter(
    (card) => replyText.includes(card.id) || replyText.toLowerCase().includes(card.title.toLowerCase())
  );
  const pool = mentioned.length > 0 ? mentioned : all;
  return pool.slice(0, 6);
}

function extractVisibleText(response) {
  const parts = response?.candidates?.[0]?.content?.parts || [];
  const textChunks = [];
  for (const part of parts) {
    if (part.thought) continue;
    if (typeof part.text === "string" && part.text.length > 0) {
      textChunks.push(part.text);
    }
  }
  if (textChunks.length > 0) {
    return textChunks.join("").trim();
  }
  return response?.text?.()?.trim() || "";
}

async function runGeminiRound(model, contents, onDelta) {
  if (!onDelta) {
    const result = await model.generateContent({ contents });
    const response = result.response;
    const modelParts = response.candidates?.[0]?.content?.parts || [];
    return { response, modelParts };
  }

  const streamResult = await model.generateContentStream({ contents });
  const rawModelParts = [];
  let sawFunctionCall = false;

  for await (const chunk of streamResult.stream) {
    const chunkParts = chunk.candidates?.[0]?.content?.parts || [];
    for (const part of chunkParts) {
      rawModelParts.push(part);
      if (part.functionCall) {
        sawFunctionCall = true;
      } else if (!sawFunctionCall && !part.thought && part.text) {
        onDelta(part.text);
      }
    }
  }

  const response = await streamResult.response;
  const modelParts =
    rawModelParts.length > 0
      ? rawModelParts
      : response.candidates?.[0]?.content?.parts || [];
  return { response, modelParts };
}

function detectCategoryFromText(lowerText) {
  const aliases = [
    { category: "Mountains", keywords: ["mountain", "mountains", "hill", "hills", "trek", "snow"] },
    { category: "Amazing pools", keywords: ["amazing pools", "pool", "pools", "swim"] },
    { category: "Boats", keywords: ["boat", "boats", "houseboat", "backwater", "backwaters", "cruise"] },
    { category: "Castles", keywords: ["castle", "castles", "palace", "fort"] },
    { category: "Iconic cities", keywords: ["iconic cities", "iconic city"] },
    { category: "Farms", keywords: ["farm", "farms", "countryside", "vineyard", "orchard"] },
    { category: "Camping", keywords: ["camp", "camping", "tent", "glamping"] },
    { category: "Arctic", keywords: ["arctic", "igloo", "glacier"] },
    { category: "Domes", keywords: ["dome", "domes", "geodesic", "pod"] },
    { category: "Rooms", keywords: ["room", "rooms", "suite", "studio"] },
  ];

  for (const entry of aliases) {
    if (entry.keywords.some((kw) => new RegExp(`\\b${escapeRegex(kw)}\\b`, "i").test(lowerText))) {
      return entry.category;
    }
  }
  return null;
}

function extractFallbackQueryKeywords(message) {
  const stopWords = new Set([
    "show", "me", "find", "list", "all", "the", "a", "an", "in", "at", "on", "for",
    "of", "to", "with", "and", "or", "is", "are", "was", "what", "which", "where",
    "any", "best", "top", "good", "cheapest", "cheap", "budget", "under", "below",
    "less", "than", "above", "over", "listings", "listing", "stays", "stay", "places",
    "place", "properties", "property", "tell", "about", "please", "can", "you",
    "i", "want", "need", "looking", "recommend", "compare", "price", "cost", "per",
    "night", "nights", "spots", "spot", "available", "availability", "reviews",
    "review", "rating", "ratings", "trending", "popular", "how", "many", "rs", "inr",
    "near", "around", "give", "suggest", "options", "vacations", "vacation", "trip", "trips",
  ]);

  const tokens = message
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stopWords.has(w) && !/^\d+$/.test(w));

  return tokens;
}

async function runDatabaseFallback({ message, user, resolvedContext, reason }) {
  const lower = message.toLowerCase();
  const cardMap = new Map();
  const toolsUsed = [];
  const notice =
    reason === "missing_key"
      ? "\n\n---\n> *Live catalog search is active (`GEMINI_API_KEY` is not yet configured in `.env`, so responses are generated directly from MongoDB queries).*"
      : "\n\n---\n> *Gemini AI is temporarily unavailable; this answer was generated directly from live MongoDB listing data.*";

  // 0. Greetings & general help
  if (/^(hi+|hello+|hey+|good\s+(morning|afternoon|evening)|how\s+are\s+you[?!.]*|what'?s\s+up[?!.]*|thanks?|thank\s+you|help)[?!.\s]*$/i.test(lower.trim())) {
    toolsUsed.push("get_platform_stats");
    const stats = await toolGetPlatformStats();
    const topStays = (stats.topTrending || []).slice(0, 3);
    topStays.forEach((s) => cardMap.set(s.id, s));
    const lines = [
      "### Doing great — ready to help you explore Wanderlust!",
      "",
      `I currently have access to **${stats.totalListings}** live stays across **${(stats.categories || []).length}** categories. Here is what you can ask me:`,
      "- **Search & filter:** *\"Find mountain stays under ₹5,000/night\"* or *\"Show beach villas in Goa\"*",
      "- **Reviews & details:** *\"What do guests say about [listing]?\"*",
      "- **Availability & pricing:** *\"Calculate cost for 3 nights and 2 spots\"*",
      "- **Compare stays:** *\"Compare our top trending listings\"*",
    ];
    return {
      reply: lines.join("\n") + notice,
      listings: topStays,
      suggestions: buildSuggestedPrompts({ resolvedContext, returnedListings: topStays, user }),
      toolsUsed,
      fallbackUsed: true,
    };
  }

  // 1. Personal trips/wishlist query
  if (/\b(my trips|my bookings|my wishlist|saved stays|favorites)\b/i.test(lower)) {
    toolsUsed.push("get_my_trips_and_wishlist");
    const data = await toolGetMyTripsAndWishlist(user);
    collectCardsFromToolResult("get_my_trips_and_wishlist", data, cardMap);

    if (!data.authenticated) {
      return {
        reply:
          "### Sign in to view your trips & wishlist\n\nPlease [log in](/login) first so I can check your booked stays and saved wishlist." +
          notice,
        listings: [],
        suggestions: ["Show top trending stays right now", "Find stays under ₹5,000 per night"],
        toolsUsed,
        fallbackUsed: true,
      };
    }

    const lines = [`### Your Wanderlust Summary (${data.username})`, ""];
    lines.push(`- **Booked trips:** ${data.tripsCount}`);
    lines.push(`- **Saved wishlist stays:** ${data.wishlistCount}`);
    if (data.trips.length > 0) {
      lines.push("", "| Stay | Dates | Guests/Spots | Total | Status |", "|---|---|---|---|---|");
      data.trips.slice(0, 6).forEach((t) => {
        const title = t.listing ? `[${t.listing.title}](${t.listing.url})` : "Removed listing";
        lines.push(
          `| ${title} | ${t.checkIn} → ${t.checkOut} | ${t.spotsBooked} | ${t.totalPriceFormatted} | ${t.status} |`
        );
      });
    }
    const cards = Array.from(cardMap.values()).slice(0, 6);
    return {
      reply: lines.join("\n") + notice,
      listings: cards,
      suggestions: buildSuggestedPrompts({ resolvedContext, returnedListings: cards, user }),
      toolsUsed,
      fallbackUsed: true,
    };
  }

  // 2. Context-aware current listing query
  if (
    resolvedContext.currentListing &&
    !/\b(similar|other|else|another|all listings|all stays)\b/i.test(lower) &&
    /\b(this|here|it|review|reviews|rating|book|availab|calculate|night|nights|spot|spots|host|owner|summary|summarize|pros|cons|worth|where|location|price|cost|detail)\b/i.test(lower)
  ) {
    const id = resolvedContext.currentListing.id;
    const dateMatches = message.match(/\b\d{4}-\d{2}-\d{2}\b/g);
    const spotsMatch = lower.match(/(\d+)\s*spot/);
    const nightsMatch = lower.match(/(\d+)\s*night/);

    toolsUsed.push("get_listing_details");
    const details = await toolGetListingDetails({ listingId: id });
    collectCardsFromToolResult("get_listing_details", details, cardMap);

    if (details.found) {
      const l = details.listing;
      const lines = [
        `### [${l.title}](${l.url})`,
        "",
        `- **Location:** ${l.location}, ${l.country} · **Category:** ${l.category}`,
        `- **Price:** ${l.priceFormatted}/night · **Available spots:** ${l.totalSpots}`,
        `- **Host:** ${l.ownerUsername}`,
        `- **Guest Rating:** ${l.avgRating ? `${l.avgRating} ★ (${l.reviewCount} reviews)` : "No reviews yet"}`,
      ];

      if (dateMatches && dateMatches.length >= 2) {
        toolsUsed.push("check_listing_availability");
        const avail = await toolCheckListingAvailability({
          listingId: id,
          checkIn: dateMatches[0],
          checkOut: dateMatches[1],
          spotsRequested: spotsMatch ? parseInt(spotsMatch[1], 10) : 1,
        });
        lines.push(
          "",
          "#### Availability & Cost",
          avail.error
            ? `- ${avail.error}`
            : `- **${avail.checkIn} → ${avail.checkOut} (${avail.totalNights} nights, ${avail.spotsRequested} spot(s)):** ${avail.available ? `Available (${avail.spotsRemaining} spot(s) left)` : `Only ${avail.spotsRemaining} spot(s) remaining`} · **Total:** ${avail.estimatedTotalPriceFormatted}`
        );
      } else if (nightsMatch && typeof l.price === "number") {
        const nights = Math.max(parseInt(nightsMatch[1], 10), 1);
        const spots = spotsMatch ? Math.max(parseInt(spotsMatch[1], 10), 1) : 1;
        const total = nights * l.price * spots;
        lines.push(
          "",
          `#### Estimated Cost`,
          `- ${nights} night(s) × ${l.priceFormatted} × ${spots} spot(s) = **${formatINR(total)}**`
        );
      }

      if (l.reviewSummary) {
        lines.push("", `> **Guest sentiment:** ${l.reviewSummary}`);
      }
      if (l.recentReviews.length > 0) {
        lines.push("", "#### Recent Reviews");
        l.recentReviews.slice(0, 3).forEach((r) => {
          lines.push(`- **${r.rating}★** by *${r.author}*: ${r.comment}`);
        });
      }

      const cards = Array.from(cardMap.values());
      return {
        reply: lines.join("\n") + notice,
        listings: cards,
        suggestions: buildSuggestedPrompts({ resolvedContext, returnedListings: cards, user }),
        toolsUsed,
        fallbackUsed: true,
      };
    }
  }

  // 3. Platform overview stats
  if (/\b(how many|total listings|categories|overview|summary of all|catalog)\b/i.test(lower)) {
    toolsUsed.push("get_platform_stats");
    const stats = await toolGetPlatformStats();
    collectCardsFromToolResult("get_platform_stats", stats, cardMap);

    const lines = [
      `### Wanderlust Catalog Overview`,
      "",
      `There are currently **${stats.totalListings}** active listings on Wanderlust${
        stats.priceOverview
          ? `, ranging from **${formatINR(stats.priceOverview.minPrice)}** to **${formatINR(stats.priceOverview.maxPrice)}** per night (average **${formatINR(stats.priceOverview.avgPrice)}**).`
          : "."
      }`,
    ];

    if (stats.categories.length > 0) {
      lines.push("", "| Category | Listings | Price Range |", "|---|---:|---|");
      stats.categories.forEach((c) => {
        lines.push(
          `| ${c.category} | ${c.count} | ${formatINR(c.minPrice)} – ${formatINR(c.maxPrice)} |`
        );
      });
    }

    const cards = Array.from(cardMap.values()).slice(0, 6);
    return {
      reply: lines.join("\n") + notice,
      listings: cards,
      suggestions: buildSuggestedPrompts({ resolvedContext, returnedListings: cards, user }),
      toolsUsed,
      fallbackUsed: true,
    };
  }

  // 4. General listing search fallback
  const maxPriceMatch = lower.match(/(?:under|below|less than|max|budget|upto|up to)\s*₹?\s*(\d[\d,]*)/);
  const minPriceMatch = lower.match(/(?:above|over|more than|min)\s*₹?\s*(\d[\d,]*)/);
  const spotsMatch = lower.match(/(\d+)\s*spots?/);
  const category = detectCategoryFromText(lower);
  const keywords = extractFallbackQueryKeywords(message);

  let sortBy = "trending";
  if (/\b(cheap|cheapest|lowest|budget|affordable)\b/.test(lower)) sortBy = "price_asc";
  else if (/\b(expensive|luxury|highest price|costliest)\b/.test(lower)) sortBy = "price_desc";
  else if (/\b(best rated|highest rated|top rated|rating)\b/.test(lower)) sortBy = "rating_desc";

  const searchArgs = {
    sortBy,
    limit: 6,
  };
  if (category) searchArgs.category = category;
  if (maxPriceMatch) searchArgs.maxPrice = Number(maxPriceMatch[1].replace(/,/g, ""));
  if (minPriceMatch) searchArgs.minPrice = Number(minPriceMatch[1].replace(/,/g, ""));
  if (spotsMatch) searchArgs.minSpots = parseInt(spotsMatch[1], 10);
  if (keywords.length > 0) {
    searchArgs.query = keywords[0];
  }

  toolsUsed.push("search_listings");
  let result;
  if (keywords.length > 1) {
    const multiResults = await Promise.all(
      keywords.slice(0, 3).map((kw) => toolSearchListings({ ...searchArgs, query: kw, limit: 3 }))
    );
    const merged = new Map();
    multiResults.forEach((r) => r.listings.forEach((item) => merged.set(item.id, item)));
    result = { count: merged.size, listings: Array.from(merged.values()).slice(0, 6) };
  } else {
    result = await toolSearchListings(searchArgs);
  }

  let noExactMatchLabel = null;
  if (result.listings.length === 0) {
    noExactMatchLabel = keywords.length > 0 ? keywords.join(" ") : category || "your filters";
    if (searchArgs.query && category) {
      delete searchArgs.query;
      result = await toolSearchListings(searchArgs);
    }
  }
  if (result.listings.length === 0) {
    result = await toolSearchListings({ sortBy: "trending", limit: 4 });
  }

  collectCardsFromToolResult("search_listings", result, cardMap);
  const listings = Array.from(cardMap.values());

  if (listings.length === 0) {
    return {
      reply:
        "### No listings found\n\nThere are currently no listings stored in the Wanderlust database yet." +
        notice,
      listings: [],
      suggestions: ["Show platform overview"],
      toolsUsed,
      fallbackUsed: true,
    };
  }

  const lines = noExactMatchLabel
    ? [
        `### No exact listings found for "${noExactMatchLabel}"`,
        "",
        `There are currently no Wanderlust listings matching **${noExactMatchLabel}**. Here are top available stays you can explore instead:`,
        "",
        "| Stay | Location | Category | Price/Night | Rating | Spots |",
        "|---|---|---|---:|---:|---:|",
      ]
    : [
        `### Matching Wanderlust Stays (${listings.length})`,
        "",
        "| Stay | Location | Category | Price/Night | Rating | Spots |",
        "|---|---|---|---:|---:|---:|",
      ];

  listings.forEach((l) => {
    const ratingStr = l.avgRating ? `${l.avgRating} ★ (${l.reviewCount})` : "New";
    lines.push(
      `| [${l.title}](${l.url}) | ${l.location}, ${l.country} | ${l.category} | ${l.priceFormatted} | ${ratingStr} | ${l.totalSpots} |`
    );
  });

  return {
    reply: lines.join("\n") + notice,
    listings,
    suggestions: buildSuggestedPrompts({ resolvedContext, returnedListings: listings, user }),
    toolsUsed,
    fallbackUsed: true,
  };
}

async function executeChatbotTurn({ message, history, user, pageContext, onStatus, onDelta }) {
  const cleanMessage = typeof message === "string" ? message.trim() : "";
  if (!cleanMessage) {
    throw new Error("Message cannot be empty.");
  }

  const resolvedContext = await resolvePageContext(pageContext);
  const apiKey = process.env.GEMINI_API_KEY?.trim();

  if (!apiKey) {
    onStatus?.("Searching Wanderlust database...");
    return runDatabaseFallback({
      message: cleanMessage,
      user,
      resolvedContext,
      reason: "missing_key",
    });
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  const systemInstruction = buildSystemInstruction({ user, resolvedContext });
  const model = genAI.getGenerativeModel({
    model: DEFAULT_MODEL,
    systemInstruction,
    tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
    generationConfig: {
      temperature: 0.4,
      maxOutputTokens: 2048,
    },
  });

  const cleanHistory = sanitizeHistory(history);
  const contents = [...cleanHistory, { role: "user", parts: [{ text: cleanMessage }] }];
  const cardMap = new Map();
  const toolsUsed = [];

  try {
    onStatus?.("Understanding your request...");
    let finalResponse = null;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const { response, modelParts } = await runGeminiRound(model, contents, onDelta);
      if (modelParts.length > 0) {
        contents.push({ role: "model", parts: modelParts });
      }

      const calls = response.functionCalls?.();
      if (!calls || calls.length === 0) {
        finalResponse = response;
        break;
      }

      const functionResponses = [];
      for (const call of calls) {
        toolsUsed.push(call.name);
        onStatus?.(TOOL_STATUS_LABELS[call.name] || "Querying Wanderlust data...");
        const output = await executeToolCall(call.name, call.args || {}, user);
        collectCardsFromToolResult(call.name, output, cardMap);
        functionResponses.push({
          functionResponse: {
            name: call.name,
            response: output,
          },
        });
      }

      contents.push({ role: "user", parts: functionResponses });
    }

    const replyText = extractVisibleText(finalResponse);
    if (!replyText) {
      throw new Error("Empty model response");
    }

    const relevantCards = selectRelevantCards(replyText, cardMap);
    return {
      reply: replyText,
      listings: relevantCards,
      suggestions: buildSuggestedPrompts({
        resolvedContext,
        returnedListings: relevantCards,
        user,
      }),
      toolsUsed: [...new Set(toolsUsed)],
      fallbackUsed: false,
    };
  } catch (err) {
    console.error("Chatbot Gemini error:", err.message);
    onStatus?.("Fetching directly from Wanderlust listings...");
    return runDatabaseFallback({
      message: cleanMessage,
      user,
      resolvedContext,
      reason: "gemini_error",
    });
  }
}

module.exports = {
  executeChatbotTurn,
  CATEGORIES,
  TOOL_DECLARATIONS,
};
