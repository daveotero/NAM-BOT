/**
 * Colab features that are built and tested but not offered yet.
 *
 * parallelJobs: a second Colab GPU. Google declined every live request for one, so it has only
 * worked in simulation. While this is off the limit is always one, a saved limit of two is
 * dropped, and Settings does not show the option. Tests turn it on to keep the code covered.
 */
export const COLAB_FEATURES: { parallelJobs: boolean } = { parallelJobs: false }
