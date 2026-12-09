const express = require('express');
const router = express.Router();
const Plan = require('../models/Plan');
const User = require('../models/User');
const Purchase = require('../models/Purchase');
const auth = require('../middleware/auth');
const admin = require('../middleware/admin');
const superAdmin = require('../middleware/superAdmin');
const { logActivity } = require('../utils/logger');

// Get all active plans
router.get('/', async (req, res) => {
  try {
    const filter = req.query.includeUnpublished === 'true'
      ? { isActive: { $ne: false } }
      : { isActive: { $ne: false }, isPublished: { $ne: false } };
    const plans = await Plan.find(filter).sort({ order: 1, amount: 1 });
    res.json(plans);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ msg: 'Server error' });
  }
});

// Toggle plan published status (Admin only)
router.put('/:id/toggle-publish', [auth, admin], async (req, res) => {
  try {
    const plan = await Plan.findById(req.params.id);
    if (!plan) return res.status(404).json({ msg: 'Plan not found' });
    plan.isPublished = plan.isPublished === false ? true : false;
    await plan.save();
    await logActivity(req, 'UPDATE', 'Plan', `${plan.isPublished ? 'Published' : 'Unpublished'} plan: "${plan.name}"`);
    res.json({ _id: plan._id, isPublished: plan.isPublished });
  } catch (err) {
    console.error('Error toggling plan publish status:', err);
    res.status(500).json({ msg: 'Server error' });
  }
});

// Reorder plans (Admin only)
router.put('/reorder', [auth, admin], async (req, res) => {
  try {
    const { orderedIds } = req.body;
    if (!Array.isArray(orderedIds)) {
      return res.status(400).json({ msg: 'orderedIds array is required' });
    }
    const bulkOps = orderedIds.map((id, index) => ({
      updateOne: {
        filter: { _id: id },
        update: { $set: { order: index } }
      }
    }));
    if (bulkOps.length > 0) {
      await Plan.bulkWrite(bulkOps);
    }
    await logActivity(req, 'UPDATE', 'Plan', `Reordered ${orderedIds.length} plans`);
    const updatedPlans = await Plan.find({ isActive: { $ne: false } }).sort({ order: 1, amount: 1 });
    res.json(updatedPlans);
  } catch (err) {
    console.error('Error reordering plans:', err);
    res.status(500).json({ msg: 'Server error: ' + err.message });
  }
});

// Create plan (Admin only)
router.post('/', [auth, superAdmin], async (req, res) => {
  try {
    const newPlan = new Plan(req.body);
    const plan = await newPlan.save();
    await logActivity(req, 'CREATE', 'Plan', `Created plan: "${plan.name}" (Amount: €${plan.amount})`);
    res.json(plan);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ msg: 'Server error' });
  }
});

// Update plan (Admin only)
router.put('/:id', [auth, superAdmin], async (req, res) => {
  try {
    const plan = await Plan.findById(req.params.id);
    if (!plan) return res.status(404).json({ msg: 'Plan not found' });
    const updated = await Plan.findByIdAndUpdate(req.params.id, { $set: req.body }, { new: true });
    await logActivity(req, 'UPDATE', 'Plan', `Updated plan: "${updated.name}"`);
    res.json(updated);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ msg: 'Server error' });
  }
});

// Delete plan (Admin only)
router.delete('/:id', [auth, superAdmin], async (req, res) => {
  try {
    const plan = await Plan.findById(req.params.id);
    if (!plan) return res.status(404).json({ msg: 'Plan not found' });
    await plan.deleteOne();
    await logActivity(req, 'DELETE', 'Plan', `Deleted plan: "${plan.name}"`);
    res.json({ msg: 'Plan removed' });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ msg: 'Server error' });
  }
});

// Purchase a plan
router.post('/purchase', auth, async (req, res) => {
  const { planId, stripeTokenId } = req.body;

  try {
    const plan = await Plan.findById(planId);
    if (!plan) return res.status(404).json({ msg: 'Plan not found' });

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ msg: 'User not found' });

    const now = new Date();
    // Check if user has an active plan
    const activePlan = user.activePlans.find(ap => ap.expiryDate > now);

    if (activePlan) {
      // 1. Can't purchase an already active plan
      if (activePlan.planId && activePlan.planId.toString() === plan._id.toString()) {
        return res.status(400).json({ msg: 'This plan is already active on your account.' });
      }

      // 2. Can't purchase a plan with lower amount/month than currently active plan
      const activePlanDetails = await Plan.findById(activePlan.planId);
      if (activePlanDetails) {
        const activeMonthlyRate = activePlanDetails.billingCycle === 'Yearly' 
          ? activePlanDetails.amount / 12 
          : activePlanDetails.amount;
        const targetMonthlyRate = plan.billingCycle === 'Yearly' 
          ? plan.amount / 12 
          : plan.amount;

        if (targetMonthlyRate < activeMonthlyRate) {
          return res.status(400).json({ 
            msg: `You cannot downgrade to a plan with a lower price than your current active plan (${activePlanDetails.name}).` 
          });
        }
      }
    }

    // Check verification badge level requirement for community plans
    // Note: Entry-level 'enthusiast' tier is open to newly signed-up users so they can proceed to Home,
    // while 'professional' and 'entrepreneur' strictly require their respective verified badges.
    if (plan.requiredBadge && plan.requiredBadge !== 'none' && plan.requiredBadge !== 'enthusiast') {
      const badgeHierarchy = { none: 0, enthusiast: 1, professional: 2, entrepreneur: 3 };
      const userBadgeLevel = badgeHierarchy[user.verificationBadge || 'none'] || 0;
      const requiredLevel = badgeHierarchy[plan.requiredBadge] || 1;

      if (userBadgeLevel < requiredLevel) {
        return res.status(403).json({
          msg: `This plan requires a verified ${plan.requiredBadge.toUpperCase()} badge. Your current badge level only allows plans up to ${user.verificationBadge || 'none'}.`
        });
      }
    }

    // Stripe processing (mock if STRIPE_SECRET_KEY is not defined or is dummy placeholder)
    let paymentId = 'pi_mock_' + Math.random().toString(36).substring(2, 11) + Date.now();
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    if (stripeKey && stripeKey.startsWith('sk_')) {
      const stripe = require('stripe')(stripeKey);
      try {
        const charge = await stripe.charges.create({
          amount: Math.round(plan.amount * 100),
          currency: (plan.currency || 'EUR').toLowerCase(),
          source: stripeTokenId,
          description: `Subscription to ${plan.name} for User ${user.email}`
        });
        paymentId = charge.id;
      } catch (err) {
        console.error("Stripe Charge Error:", err);
        return res.status(400).json({ msg: `Payment failed: ${err.message}` });
      }
    } else {
      console.log(`[Stripe] Mocking payment since STRIPE_SECRET_KEY is not set to a valid key starting with 'sk_' (Key: ${stripeKey})`);
    }

    // Create Purchase document
    const purchase = new Purchase({
      userId: user._id,
      planId: plan._id,
      stripePaymentIntentId: paymentId,
      amount: plan.amount,
      currency: plan.currency || 'EUR',
      status: 'succeeded',
      purchaseDate: new Date()
    });
    await purchase.save();

    // Update User profile with cross-platform complementary plan (preserving activePlans structure for TV & mobile)
    const expiryDate = new Date();
    if (plan.billingCycle === 'Yearly') {
      expiryDate.setFullYear(expiryDate.getFullYear() + 1);
    } else {
      expiryDate.setMonth(expiryDate.getMonth() + 1);
    }

    const isCommunityPlan = plan.type === 'community' || (plan.name || '').toLowerCase().includes('space');
    const tierOrder = { free: 0, enthusiast: 1, basic: 1, professional: 2, plus: 2, entrepreneur: 3, pro: 3 };

    if (isCommunityPlan) {
      const tier = (plan.name || '').toLowerCase().includes('entrepreneur')
        ? 'entrepreneur'
        : (plan.name || '').toLowerCase().includes('professional')
        ? 'professional'
        : 'enthusiast';

      user.communitySubscription = {
        tier,
        expiryDate,
        unlockedMembers: user.communitySubscription?.unlockedMembers || []
      };

      // Grant complementary minimum Interplanetary plan with the same duration (keep existing higher/longer web plan if active)
      const now = new Date();
      const hasLongerWebPlan = (user.activePlans || []).some(
        ap => ap.expiryDate && new Date(ap.expiryDate) >= expiryDate
      );
      if (!hasLongerWebPlan) {
        let minWebPlan = await Plan.findOne({
          type: { $nin: ['community', 'adsPlan'] },
          billingCycle: plan.billingCycle
        }).sort({ amount: 1 });
        if (!minWebPlan) {
          minWebPlan = await Plan.findOne({ type: { $nin: ['community', 'adsPlan'] } }).sort({ amount: 1 });
        }
        if (minWebPlan) {
          user.activePlans = [{
            planName: minWebPlan.name,
            planId: minWebPlan._id,
            expiryDate
          }];
        }
      }
    } else {
      // Interplanetary plan purchased -> keep exact activePlans structure for TV & mobile compatibility
      user.activePlans = [{
        planName: plan.name,
        planId: plan._id,
        expiryDate
      }];

      // Grant complementary minimum Community plan ('enthusiast') with the same duration
      const existingComm = user.communitySubscription || {};
      const existingCommActive = existingComm.tier && existingComm.tier !== 'free' &&
        (!existingComm.expiryDate || new Date(existingComm.expiryDate) > new Date());
      const finalTier = existingCommActive && (tierOrder[existingComm.tier] || 0) > 1
        ? existingComm.tier
        : 'enthusiast';
      const finalExpiry = existingCommActive && existingComm.expiryDate && new Date(existingComm.expiryDate) > expiryDate
        ? existingComm.expiryDate
        : expiryDate;

      user.communitySubscription = {
        tier: finalTier,
        expiryDate: finalExpiry,
        unlockedMembers: existingComm.unlockedMembers || []
      };
    }

    await user.save();

    const updatedUser = await User.findById(user._id).select('-password');
    res.json(updatedUser);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ msg: 'Server error' });
  }
});

// @route   POST api/plans/confirm-purchase
// @desc    Record external/mobile Stripe purchase & update user plan
// @access  Private
router.post('/confirm-purchase', auth, async (req, res) => {
  const { planId, paymentIntentId } = req.body;

  try {
    const plan = await Plan.findById(planId);
    if (!plan) return res.status(404).json({ msg: 'Plan not found' });

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ msg: 'User not found' });

    // Create Purchase document
    const purchase = new Purchase({
      userId: user._id,
      planId: plan._id,
      stripePaymentIntentId: paymentIntentId || ('pi_external_' + Math.random().toString(36).substring(2, 11) + Date.now()),
      amount: plan.amount,
      currency: plan.currency || 'EUR',
      status: 'succeeded',
      purchaseDate: new Date()
    });
    await purchase.save();

    // Update User profile with cross-platform complementary plan (preserving activePlans structure for TV & mobile)
    const expiryDate = new Date();
    if (plan.billingCycle === 'Yearly') {
      expiryDate.setFullYear(expiryDate.getFullYear() + 1);
    } else {
      expiryDate.setMonth(expiryDate.getMonth() + 1);
    }

    const isCommunityPlan = plan.type === 'community' || (plan.name || '').toLowerCase().includes('space');
    const tierOrder = { free: 0, enthusiast: 1, basic: 1, professional: 2, plus: 2, entrepreneur: 3, pro: 3 };

    if (isCommunityPlan) {
      const tier = (plan.name || '').toLowerCase().includes('entrepreneur')
        ? 'entrepreneur'
        : (plan.name || '').toLowerCase().includes('professional')
        ? 'professional'
        : 'enthusiast';

      user.communitySubscription = {
        tier,
        expiryDate,
        unlockedMembers: user.communitySubscription?.unlockedMembers || []
      };

      // Grant complementary minimum Interplanetary plan with the same duration (keep existing higher/longer web plan if active)
      const now = new Date();
      const hasLongerWebPlan = (user.activePlans || []).some(
        ap => ap.expiryDate && new Date(ap.expiryDate) >= expiryDate
      );
      if (!hasLongerWebPlan) {
        let minWebPlan = await Plan.findOne({
          type: { $nin: ['community', 'adsPlan'] },
          billingCycle: plan.billingCycle
        }).sort({ amount: 1 });
        if (!minWebPlan) {
          minWebPlan = await Plan.findOne({ type: { $nin: ['community', 'adsPlan'] } }).sort({ amount: 1 });
        }
        if (minWebPlan) {
          user.activePlans = [{
            planName: minWebPlan.name,
            planId: minWebPlan._id,
            expiryDate
          }];
        }
      }
    } else {
      // Interplanetary plan purchased -> keep exact activePlans structure for TV & mobile compatibility
      user.activePlans = [{
        planName: plan.name,
        planId: plan._id,
        expiryDate
      }];

      // Grant complementary minimum Community plan ('enthusiast') with the same duration
      const existingComm = user.communitySubscription || {};
      const existingCommActive = existingComm.tier && existingComm.tier !== 'free' &&
        (!existingComm.expiryDate || new Date(existingComm.expiryDate) > new Date());
      const finalTier = existingCommActive && (tierOrder[existingComm.tier] || 0) > 1
        ? existingComm.tier
        : 'enthusiast';
      const finalExpiry = existingCommActive && existingComm.expiryDate && new Date(existingComm.expiryDate) > expiryDate
        ? existingComm.expiryDate
        : expiryDate;

      user.communitySubscription = {
        tier: finalTier,
        expiryDate: finalExpiry,
        unlockedMembers: existingComm.unlockedMembers || []
      };
    }

    await user.save();

    const updatedUser = await User.findById(user._id).select('-password');
    res.json(updatedUser);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ msg: 'Server error' });
  }
});

module.exports = router;
